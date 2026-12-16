"""Facilitator-side cooperative refund execution."""

from __future__ import annotations

import time
from typing import Any

try:
    from eth_utils import to_checksum_address
    from web3 import Web3
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from .....pending_settlement_store import PendingSettlementStore
from .....schemas import PaymentRequirements, SettleResponse
from ...constants import ERR_SETTLEMENT_PENDING
from ...settle_receipt import wait_for_receipt_and_build_response
from ...signer import FacilitatorEvmSigner
from ...types import TransactionReceipt
from ...utils import truncate_error_message
from ..abi import BATCH_SETTLEMENT_ABI
from ..authorizer_signer import sign_claim_batch, sign_refund
from ..constants import BATCH_SETTLEMENT_ADDRESS
from ..errors import (
    ERR_AUTHORIZER_ADDRESS_MISMATCH,
    ERR_AUTHORIZER_NOT_CONFIGURED,
    ERR_REFUND_AUTHORIZER_SIGNATURE,
    ERR_REFUND_NO_BALANCE,
    ERR_REFUND_SIMULATION_FAILED,
    ERR_REFUND_TRANSACTION_FAILED,
    ERR_REFUNDED_EVENT_MISMATCH,
    ERR_RPC_READ_FAILED,
    ERR_TRANSACTION_REVERTED,
)
from ..receipt_events import (
    ChannelClosedEvent,
    ClaimedEvent,
    DepositedEvent,
    RefundedEvent,
    find_channel_events,
)
from ..types import (
    AuthorizerSigner,
    ChannelState,
    EnrichedRefundPayload,
)
from ..utils import compute_channel_id
from .claim import build_voucher_claim_args
from .utils import (
    read_channel_state,
    receipt_logs_unavailable_response,
    to_channel_state_extra,
    to_contract_channel_config,
    validate_channel_config,
)


def refund_settlement_cache_key(channel_id: str, refund_nonce: str) -> str:
    """Pending-store key for a refund.

    Every refund consumes the channel's ``refundNonce``, so channel and nonce identify one
    refund whatever amount a retry recomputes.
    """
    return f"batch-settlement-refund:{channel_id.lower()}:{refund_nonce}"


def _get_refundable_amount(
    payload: EnrichedRefundPayload,
    pre_state: ChannelState,
    channel_id: str,
    network: str,
) -> int | None:
    """Compute the token amount `refundWithSignature` would transfer after claims."""
    post_claim_total = pre_state.total_claimed
    for claim in payload.claims:
        claim_channel_id = compute_channel_id(claim.channel, network)
        if claim_channel_id.lower() != channel_id.lower():
            continue
        total_claimed = int(claim.total_claimed)
        if total_claimed > post_claim_total:
            post_claim_total = total_claimed

    if post_claim_total > pre_state.balance:
        return None

    requested = int(payload.amount)
    if requested == 0:
        return None

    available = pre_state.balance - post_claim_total
    return available if requested > available else requested


def _refunded_amount(logs: list[Any], channel_id: str) -> int:
    for event in find_channel_events(logs, channel_id):
        if isinstance(event, RefundedEvent):
            return event.amount
    return 0


def _event_refund_balance(logs: list[Any], channel_id: str) -> int | None:
    """Post-refund balance from a same-receipt deposit.

    ``Deposited.newBalance`` is absolute. One positive ``Refunded`` after the last deposit is
    subtracted. A negative result returns ``None`` so the pre-read is used instead.
    """
    events = find_channel_events(logs, channel_id)
    deposit_at = -1
    balance: int | None = None
    for index, event in enumerate(events):
        if isinstance(event, DepositedEvent):
            balance = event.new_balance
            deposit_at = index
    if balance is None:
        return None
    for event in events[deposit_at + 1 :]:
        if isinstance(event, RefundedEvent) and event.amount > 0:
            remaining = balance - event.amount
            return remaining if remaining >= 0 else None
    return balance


def _pre_read_refund_balance(
    pre_state: ChannelState, refunded: int, withdraw_delay: int
) -> int | None:
    """Pre-read balance minus the refund, or ``None`` when it cannot be trusted.

    ``finalizeWithdraw`` lowers the balance without a ``Refunded`` event or a ``refundNonce``
    change. It is only callable once a withdrawal is pending and ``withdrawDelay`` has elapsed,
    so the figure is an upper bound only while no withdrawal was pending at the pre-read and
    less than half of ``withdrawDelay`` has passed since then.
    """
    elapsed_ms = int(time.time() * 1000) - pre_state.read_at
    withdraw_may_have_finalized = (
        pre_state.withdraw_requested_at != 0 or elapsed_ms >= withdraw_delay * 500
    )
    balance = pre_state.balance - refunded
    return None if withdraw_may_have_finalized or balance < 0 else balance


def _derive_refund_channel_state(
    pre_state: ChannelState,
    logs: list[Any],
    channel_id: str,
    refunded: int,
    refund_nonce: int,
    withdraw_delay: int,
) -> dict[str, Any]:
    """Build the post-refund wire ``channelState`` from the pre-read and receipt events.

    A same-receipt ``Deposited.newBalance`` wins. Next, a same-receipt ``ChannelClosed`` means
    the channel is empty with no pending withdrawal. Otherwise balance is the pre-read minus
    ``Refunded.amount``, and is omitted when that figure cannot be trusted.
    """
    events = find_channel_events(logs, channel_id)
    event_balance = _event_refund_balance(logs, channel_id)
    if event_balance is None and any(isinstance(e, ChannelClosedEvent) for e in events):
        return {
            "channelId": channel_id,
            "totalClaimed": "0",
            "withdrawRequestedAt": 0,
            "refundNonce": str(refund_nonce + 1),
            "balance": "0",
        }

    claimed = [e for e in events if isinstance(e, ClaimedEvent)]
    total_claimed = claimed[-1].new_total_claimed if claimed else pre_state.total_claimed
    withdraw_requested_at = (
        0 if refunded >= pre_state.withdraw_amount else pre_state.withdraw_requested_at
    )
    balance = (
        event_balance
        if event_balance is not None
        else _pre_read_refund_balance(pre_state, refunded, withdraw_delay)
    )
    out: dict[str, Any] = {
        "channelId": channel_id,
        "totalClaimed": str(total_claimed),
        "withdrawRequestedAt": withdraw_requested_at,
        "refundNonce": str(refund_nonce + 1),
    }
    if balance is not None:
        out["balance"] = str(balance)
    return out


def _encode_calldata(function_name: str, args: list) -> bytes:
    w3 = Web3()
    contract = w3.eth.contract(
        address=to_checksum_address(BATCH_SETTLEMENT_ADDRESS),
        abi=BATCH_SETTLEMENT_ABI,
    )
    encoded = contract.encode_abi(abi_element_identifier=function_name, args=args)
    return bytes.fromhex(encoded.removeprefix("0x"))


def _failure(reason: str, network: str, message: str | None = None) -> SettleResponse:
    return SettleResponse(
        success=False,
        error_reason=reason,
        error_message=message,
        transaction="",
        network=network,
    )


def _missing_refunded_event(tx: str, network: str, payer: str) -> SettleResponse:
    return SettleResponse(
        success=False,
        error_reason=ERR_REFUNDED_EVENT_MISMATCH,
        error_message=(
            "refund receipt missing Refunded event with positive amount "
            "(possible no-op early return)"
        ),
        transaction=tx,
        network=network,
        payer=payer,
    )


def _reconcile_pending_refund(
    signer: FacilitatorEvmSigner,
    payload: EnrichedRefundPayload,
    network: str,
    channel_id: str,
    tx: str,
    pending_store: PendingSettlementStore,
    refund_key: str,
) -> SettleResponse:
    """Resolve a refund an earlier attempt broadcast but could not confirm.

    The entry stays while the refund is ``settlement_pending``, so a concurrent retry waits on
    the same transaction rather than broadcasting a second refund. That attempt's pre-state is
    gone, so the refund stays pending until a read shows the consumed refund nonce advanced.
    """
    assert payload.channel_config is not None
    payer = payload.channel_config.payer
    consumed_nonce = int(payload.refund_nonce)

    def _build_reconciled(receipt: TransactionReceipt) -> SettleResponse:
        if receipt.logs is None:
            return receipt_logs_unavailable_response(tx, network, payer)
        refunded = _refunded_amount(receipt.logs, channel_id)
        if refunded <= 0:
            return _missing_refunded_event(tx, network, payer)
        state = read_channel_state(signer, channel_id)
        if state.refund_nonce <= consumed_nonce:
            raise RuntimeError("refund confirmed but the channel state is not visible yet")
        return SettleResponse(
            success=True,
            transaction=tx,
            network=network,
            payer=payer,
            amount=str(refunded),
            extra={"channelState": to_channel_state_extra(channel_id, state)},
        )

    response = wait_for_receipt_and_build_response(
        signer,
        tx,
        network,
        payer,
        failed_reason=ERR_REFUND_TRANSACTION_FAILED,
        reverted_reason=ERR_TRANSACTION_REVERTED,
        on_success=_build_reconciled,
    )
    if response.error_reason != ERR_SETTLEMENT_PENDING:
        try:
            pending_store.delete(refund_key)
        except Exception:
            pass  # best-effort; a stale entry merely lingers until TTL expiry
    return response


def execute_refund_with_signature(
    signer: FacilitatorEvmSigner,
    payload: EnrichedRefundPayload,
    requirements: PaymentRequirements,
    authorizer_signer: AuthorizerSigner | None,
    data_suffix: str | None = None,
    delegated_refund: bool = False,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Submit a cooperative refund via `refundWithSignature`, optionally batched with claims.

    ``delegated_refund`` signs a refund that carries no ``refundAuthorizerSignature`` with
    ``authorizer_signer``; it is only safe when ``/settle`` callers are authenticated out of band.
    ``pending_store`` lets a retry reconcile against a refund an earlier attempt broadcast but
    could not confirm, keyed by channel and refund nonce.
    """
    network = str(requirements.network)
    assert payload.channel_config is not None
    payer = payload.channel_config.payer

    try:
        channel_id = compute_channel_id(payload.channel_config, network)
        refund_key = refund_settlement_cache_key(channel_id, str(payload.refund_nonce))

        if pending_store is not None:
            try:
                cached_tx = pending_store.get(refund_key)
            except Exception as e:
                # Fail closed: a retry that cannot see a recorded broadcast must not send another.
                return _failure(
                    ERR_REFUND_TRANSACTION_FAILED,
                    network,
                    truncate_error_message(f"failed to read pending refund store: {e}"),
                )
            if cached_tx is not None:
                return _reconcile_pending_refund(
                    signer, payload, network, channel_id, cached_tx, pending_store, refund_key
                )

        refund_sig_hex = payload.refund_authorizer_signature
        if not refund_sig_hex:
            if not delegated_refund or authorizer_signer is None:
                return _failure(ERR_REFUND_AUTHORIZER_SIGNATURE, network)
            if to_checksum_address(payload.channel_config.receiver_authorizer) != (
                to_checksum_address(authorizer_signer.address)
            ):
                return _failure(ERR_AUTHORIZER_ADDRESS_MISMATCH, network)
            config_err = validate_channel_config(payload.channel_config, channel_id, requirements)
            if config_err:
                return _failure(config_err, network)

        try:
            pre_state = read_channel_state(signer, channel_id)
        except Exception as e:
            return _failure(
                ERR_RPC_READ_FAILED,
                network,
                truncate_error_message(f"failed to read channel state: {e}"),
            )

        contract_addr = to_checksum_address(BATCH_SETTLEMENT_ADDRESS)
        refundable = _get_refundable_amount(payload, pre_state, channel_id, network)
        if refundable == 0:
            return _failure(ERR_REFUND_NO_BALANCE, network, "Nothing to refund")

        if not refund_sig_hex:
            if authorizer_signer is None:
                return _failure(ERR_REFUND_AUTHORIZER_SIGNATURE, network)
            refund_sig_hex = sign_refund(
                authorizer_signer, channel_id, payload.amount, str(payload.refund_nonce), network
            )
        refund_sig_bytes = bytes.fromhex(refund_sig_hex.removeprefix("0x"))

        refund_args = [
            to_contract_channel_config(payload.channel_config),
            int(payload.amount),
            int(payload.refund_nonce),
            refund_sig_bytes,
        ]

        if payload.claims:
            claim_sig_hex = payload.claim_authorizer_signature
            if not claim_sig_hex:
                if authorizer_signer is None:
                    return _failure(ERR_AUTHORIZER_NOT_CONFIGURED, network)
                claim_sig_hex = sign_claim_batch(authorizer_signer, payload.claims, network)
            claim_sig_bytes = bytes.fromhex(claim_sig_hex.removeprefix("0x"))
            claim_args = [build_voucher_claim_args(payload.claims), claim_sig_bytes]

            claim_calldata = _encode_calldata("claimWithSignature", claim_args)
            refund_calldata = _encode_calldata("refundWithSignature", refund_args)
            function_name = "multicall"
            call_args: list[Any] = [[claim_calldata, refund_calldata]]
        else:
            function_name = "refundWithSignature"
            call_args = refund_args

        try:
            signer.read_contract(contract_addr, BATCH_SETTLEMENT_ABI, function_name, *call_args)
        except Exception as e:
            return _failure(ERR_REFUND_SIMULATION_FAILED, network, truncate_error_message(str(e)))

        tx = signer.write_contract(
            contract_addr,
            BATCH_SETTLEMENT_ABI,
            function_name,
            *call_args,
            data_suffix=data_suffix,
        )

        def _build_refund_success(receipt: TransactionReceipt) -> SettleResponse:
            if receipt.logs is None:
                return receipt_logs_unavailable_response(tx, network, payer)
            refunded = _refunded_amount(receipt.logs, channel_id)
            if refunded <= 0:
                return _missing_refunded_event(tx, network, payer)
            channel_state = _derive_refund_channel_state(
                pre_state,
                receipt.logs,
                channel_id,
                refunded,
                int(payload.refund_nonce),
                int(payload.channel_config.withdraw_delay),
            )
            return SettleResponse(
                success=True,
                transaction=tx,
                network=network,
                payer=payer,
                amount=str(refunded),
                extra={"channelState": channel_state},
            )

        return wait_for_receipt_and_build_response(
            signer,
            tx,
            network,
            payer,
            failed_reason=ERR_REFUND_TRANSACTION_FAILED,
            reverted_reason=ERR_TRANSACTION_REVERTED,
            on_success=_build_refund_success,
            pending_store=pending_store,
            pending_key=refund_key,
        )
    except Exception as e:
        return _failure(ERR_REFUND_TRANSACTION_FAILED, network, truncate_error_message(str(e)))


__all__ = ["execute_refund_with_signature", "refund_settlement_cache_key"]
