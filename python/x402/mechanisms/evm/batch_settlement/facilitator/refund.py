"""Facilitator-side cooperative refund execution."""

from __future__ import annotations

import time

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
from ..authorizer_signer import sign_claim_batch
from ..constants import (
    BATCH_SETTLEMENT_ADDRESS,
    CHANNEL_STATE_POLL_INTERVAL_S,
    CHANNEL_STATE_POLL_S,
)
from ..errors import (
    ERR_AUTHORIZER_NOT_CONFIGURED,
    ERR_REFUND_AUTHORIZER_SIGNATURE,
    ERR_REFUND_NO_BALANCE,
    ERR_REFUND_SIMULATION_FAILED,
    ERR_REFUND_TRANSACTION_FAILED,
    ERR_REFUNDED_EVENT_MISMATCH,
)
from ..types import (
    AuthorizerSigner,
    ChannelState,
    EnrichedRefundPayload,
)
from ..utils import compute_channel_id
from .claim import build_voucher_claim_args
from .utils import read_channel_state, to_channel_state_extra, to_contract_channel_config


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


def _build_refund_extra(
    payload: EnrichedRefundPayload,
    channel_id: str,
    pre_state: ChannelState | None,
) -> tuple[str, dict]:
    pre_total = pre_state.total_claimed if pre_state else 0
    pre_balance = pre_state.balance if pre_state else 0
    pre_refund_nonce = pre_state.refund_nonce if pre_state else 0

    last_claim_total = int(payload.claims[-1].total_claimed) if payload.claims else pre_total
    post_claim_total = max(last_claim_total, pre_total)

    available = pre_balance - post_claim_total
    requested = int(payload.amount)
    actual = available if requested > available else requested

    return str(actual), {
        "channelState": {
            "channelId": channel_id,
            "balance": str(pre_balance - actual),
            "totalClaimed": str(post_claim_total),
            "withdrawRequestedAt": 0,
            "refundNonce": str(pre_refund_nonce + 1),
        }
    }


def _build_refund_extra_from_post_state(
    channel_id: str,
    pre_state: ChannelState,
    post_state: ChannelState,
) -> tuple[str, dict]:
    actual = pre_state.balance - post_state.balance if pre_state.balance > post_state.balance else 0
    return str(actual), {
        "channelState": {
            "channelId": channel_id,
            "balance": str(post_state.balance),
            "totalClaimed": str(post_state.total_claimed),
            "withdrawRequestedAt": post_state.withdraw_requested_at,
            "refundNonce": str(post_state.refund_nonce),
        }
    }


def _read_post_refund_state(
    signer: FacilitatorEvmSigner, channel_id: str, submitted_nonce: str
) -> ChannelState | None:
    expected = int(submitted_nonce) + 1
    deadline = time.time() + CHANNEL_STATE_POLL_S
    while True:
        try:
            state = read_channel_state(signer, channel_id)
        except Exception:
            return None
        if state.refund_nonce >= expected:
            return state
        if time.time() >= deadline:
            return None
        time.sleep(CHANNEL_STATE_POLL_INTERVAL_S)


def _encode_calldata(function_name: str, args: list) -> bytes:
    w3 = Web3()
    contract = w3.eth.contract(
        address=to_checksum_address(BATCH_SETTLEMENT_ADDRESS),
        abi=BATCH_SETTLEMENT_ABI,
    )
    encoded = contract.encode_abi(abi_element_identifier=function_name, args=args)
    return bytes.fromhex(encoded.removeprefix("0x"))


def _refund_settlement_cache_key(channel_id: str, refund_nonce: str) -> str:
    """Key a refund in the PendingSettlementStore by channel and refund nonce.

    Every refund consumes the channel's refund nonce, so channel and nonce
    identify one refund whatever amount a retry recomputes.
    """
    return f"batch-settlement-refund:{channel_id.lower()}:{refund_nonce}"


def _missing_refunded_event_response(tx: str, network: str, payer: str) -> SettleResponse:
    """Build the terminal failure for a confirmed refund with no positive Refunded event."""
    return SettleResponse(
        success=False,
        error_reason=ERR_REFUNDED_EVENT_MISMATCH,
        error_message=(
            "refund receipt missing Refunded event with positive amount (possible no-op early return)"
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
    tx_hash: str,
    pending_store: PendingSettlementStore,
    refund_key: str,
) -> SettleResponse:
    """Resolve a refund broadcast by an earlier attempt that could not confirm in time.

    The pending entry remains in ``pending_store`` while the refund is still
    ``settlement_pending`` so concurrent retries wait on the same transaction
    rather than broadcasting another. Because the earlier attempt's pre-state
    is gone, confirmation stays pending until ``read_channel_state`` reflects
    the consumed refund nonce.
    """
    assert payload.channel_config is not None
    payer = payload.channel_config.payer
    contract_addr = to_checksum_address(BATCH_SETTLEMENT_ADDRESS)
    consumed_nonce = int(payload.refund_nonce)

    def _build_reconciled_success(receipt: TransactionReceipt) -> SettleResponse:
        refunded_amount = _parse_refunded_amount(signer, receipt, contract_addr, channel_id)
        if not refunded_amount or refunded_amount == "0":
            return _missing_refunded_event_response(tx_hash, network, payer)

        # A read failure or stale refund_nonce raises so
        # wait_for_receipt_and_build_response reports ERR_SETTLEMENT_PENDING
        # and preserves the pending entry for the next retry.
        state = read_channel_state(signer, channel_id)
        if state.refund_nonce <= consumed_nonce:
            raise RuntimeError("refund confirmed but the channel state is not visible yet")

        return SettleResponse(
            success=True,
            transaction=tx_hash,
            network=network,
            payer=payer,
            amount=refunded_amount,
            extra={"channelState": to_channel_state_extra(channel_id, state)},
        )

    result = wait_for_receipt_and_build_response(
        signer,
        tx_hash,
        network,
        payer,
        failed_reason=ERR_REFUND_TRANSACTION_FAILED,
        on_success=_build_reconciled_success,
    )
    if result.error_reason != ERR_SETTLEMENT_PENDING:
        try:
            pending_store.delete(refund_key)
        except Exception:
            pass  # Best-effort: a stale entry merely lingers until TTL expiry.
    return result


def execute_refund_with_signature(
    signer: FacilitatorEvmSigner,
    payload: EnrichedRefundPayload,
    requirements: PaymentRequirements,
    authorizer_signer: AuthorizerSigner | None,
    data_suffix: str | None = None,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Submit a cooperative refund via `refundWithSignature`, optionally batched with claims.

    pending_store: Optional store letting a retried refund for the same channel
        and refund nonce reconcile against an already-broadcast transaction
        instead of re-simulating and re-broadcasting (see settlement_pending).
    """
    network = str(requirements.network)
    assert payload.channel_config is not None

    if not payload.refund_authorizer_signature:
        return SettleResponse(
            success=False,
            error_reason=ERR_REFUND_AUTHORIZER_SIGNATURE,
            transaction="",
            network=network,
        )

    try:
        channel_id = compute_channel_id(payload.channel_config, network)
        refund_key = ""
        if pending_store is not None:
            refund_key = _refund_settlement_cache_key(channel_id, payload.refund_nonce)
            try:
                cached_tx_hash = pending_store.get(refund_key)
            except Exception as e:
                return SettleResponse(
                    success=False,
                    error_reason=ERR_REFUND_TRANSACTION_FAILED,
                    error_message=truncate_error_message(
                        f"failed to read pending refund store: {e}"
                    ),
                    transaction="",
                    network=network,
                )
            if cached_tx_hash is not None:
                return _reconcile_pending_refund(
                    signer,
                    payload,
                    network,
                    channel_id,
                    cached_tx_hash,
                    pending_store,
                    refund_key,
                )

        pre_state = read_channel_state(signer, channel_id)
        contract_addr = to_checksum_address(BATCH_SETTLEMENT_ADDRESS)
        refundable = _get_refundable_amount(payload, pre_state, channel_id, network)

        if refundable == 0:
            return SettleResponse(
                success=False,
                error_reason=ERR_REFUND_NO_BALANCE,
                error_message="Nothing to refund",
                transaction="",
                network=network,
            )

        refund_sig_bytes = bytes.fromhex(payload.refund_authorizer_signature.removeprefix("0x"))

        contract_channel = to_contract_channel_config(payload.channel_config)
        refund_args = [
            contract_channel,
            int(payload.amount),
            int(payload.refund_nonce),
            refund_sig_bytes,
        ]

        if payload.claims:
            claim_sig_hex = payload.claim_authorizer_signature
            if not claim_sig_hex:
                if authorizer_signer is None:
                    return SettleResponse(
                        success=False,
                        error_reason=ERR_AUTHORIZER_NOT_CONFIGURED,
                        transaction="",
                        network=network,
                    )
                claim_sig_hex = sign_claim_batch(authorizer_signer, payload.claims, network)
            claim_sig_bytes = bytes.fromhex(claim_sig_hex.removeprefix("0x"))
            claim_args = [build_voucher_claim_args(payload.claims), claim_sig_bytes]

            claim_calldata = _encode_calldata("claimWithSignature", claim_args)
            refund_calldata = _encode_calldata("refundWithSignature", refund_args)
            multicall_args = [[claim_calldata, refund_calldata]]

            try:
                signer.read_contract(
                    contract_addr, BATCH_SETTLEMENT_ABI, "multicall", *multicall_args
                )
            except Exception as e:
                return SettleResponse(
                    success=False,
                    error_reason=ERR_REFUND_SIMULATION_FAILED,
                    error_message=truncate_error_message(str(e)),
                    transaction="",
                    network=network,
                )

            tx = signer.write_contract(
                contract_addr,
                BATCH_SETTLEMENT_ABI,
                "multicall",
                *multicall_args,
                data_suffix=data_suffix,
            )
        else:
            try:
                signer.read_contract(
                    contract_addr,
                    BATCH_SETTLEMENT_ABI,
                    "refundWithSignature",
                    *refund_args,
                )
            except Exception as e:
                return SettleResponse(
                    success=False,
                    error_reason=ERR_REFUND_SIMULATION_FAILED,
                    error_message=truncate_error_message(str(e)),
                    transaction="",
                    network=network,
                )

            tx = signer.write_contract(
                contract_addr,
                BATCH_SETTLEMENT_ABI,
                "refundWithSignature",
                *refund_args,
                data_suffix=data_suffix,
            )

        def _build_refund_success(receipt: TransactionReceipt) -> SettleResponse:
            refunded_amount = _parse_refunded_amount(signer, receipt, contract_addr, channel_id)
            if not refunded_amount or refunded_amount == "0":
                return _missing_refunded_event_response(tx, network, payload.channel_config.payer)

            post_state = (
                _read_post_refund_state(signer, channel_id, payload.refund_nonce)
                if pre_state and pre_state.withdraw_requested_at != 0
                else None
            )
            if pre_state and post_state:
                _amount, extra = _build_refund_extra_from_post_state(
                    channel_id, pre_state, post_state
                )
            else:
                _amount, extra = _build_refund_extra(payload, channel_id, pre_state)

            return SettleResponse(
                success=True,
                transaction=tx,
                network=network,
                payer=payload.channel_config.payer,
                amount=refunded_amount,
                extra=extra,
            )

        return wait_for_receipt_and_build_response(
            signer,
            tx,
            network,
            payload.channel_config.payer,
            failed_reason=ERR_REFUND_TRANSACTION_FAILED,
            on_success=_build_refund_success,
            pending_store=pending_store,
            pending_key=refund_key,
        )
    except Exception as e:
        return SettleResponse(
            success=False,
            error_reason=ERR_REFUND_TRANSACTION_FAILED,
            error_message=truncate_error_message(str(e)),
            transaction="",
            network=network,
        )


def _as_hex(value) -> str:
    if isinstance(value, bytes | bytearray):
        return Web3.to_hex(value)
    return str(value)


def _parse_refunded_amount(signer, receipt, contract_addr: str, channel_id: str) -> str:
    """Extract Refunded amount from receipt logs. Empty/"0" means fail closed.

    Looks up web3 as `web3`, `w3`, or `_w3`. Indexed bytes32 channel ids are
    compared as hex so web3.py's `bytes` decode matches `compute_channel_id`.
    """
    logs = getattr(receipt, "logs", None)
    if not logs:
        return ""
    try:
        web3 = (
            getattr(signer, "web3", None)
            or getattr(signer, "w3", None)
            or getattr(signer, "_w3", None)
        )
        if web3 is None:
            return ""
        contract = web3.eth.contract(address=contract_addr, abi=BATCH_SETTLEMENT_ABI)
        refunded_event = contract.events.Refunded()
        for log in logs:
            log_addr = getattr(log, "address", None) or (
                log.get("address") if isinstance(log, dict) else None
            )
            if log_addr is None or to_checksum_address(log_addr) != contract_addr:
                continue
            try:
                decoded = refunded_event.process_log(log)
            except Exception:
                continue
            args = decoded.get("args", {})
            log_channel = args.get("channelId")
            amount = args.get("amount", 0)
            if log_channel is None:
                continue
            if _as_hex(log_channel).lower() == channel_id.lower() and int(amount) > 0:
                return str(int(amount))
    except Exception:
        return ""
    return ""


__all__ = ["execute_refund_with_signature"]
