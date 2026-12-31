"""Permit2 helpers for the upto EVM payment scheme."""

from __future__ import annotations

import logging
import time
from typing import Any

logger = logging.getLogger("x402.permit2")

try:
    from eth_utils import to_checksum_address
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from ....interfaces import FacilitatorContext  # noqa: E402
from ....pending_settlement_store import PendingSettlementStore  # noqa: E402
from ....schemas import (  # noqa: E402
    PaymentPayload,
    PaymentRequirements,
    SettleResponse,
    VerifyResponse,
)
from ..asset_cache import start_asset_contract_check  # noqa: E402
from ..constants import (  # noqa: E402
    BALANCE_OF_ABI,
    ERR_ERC20_APPROVAL_BROADCAST_FAILED,
    ERR_ERC20_APPROVAL_TX_FAILED,
    ERR_PERMIT2_AMOUNT_MISMATCH,
    ERR_PERMIT2_DEADLINE_EXPIRED,
    ERR_PERMIT2_FAILED_TO_VERIFY_SIGNATURE,
    ERR_PERMIT2_INSUFFICIENT_BALANCE,
    ERR_PERMIT2_INVALID_DESTINATION,
    ERR_PERMIT2_INVALID_OWNER,
    ERR_PERMIT2_INVALID_SIGNATURE,
    ERR_PERMIT2_INVALID_SPENDER,
    ERR_PERMIT2_NOT_YET_VALID,
    ERR_PERMIT2_RECIPIENT_MISMATCH,
    ERR_PERMIT2_TOKEN_MISMATCH,
    ERR_UPTO_AMOUNT_EXCEEDS_PERMITTED,
    ERR_UPTO_FACILITATOR_MISMATCH,
    ERR_UPTO_FAILED_TO_GET_NETWORK_CONFIG,
    ERR_UPTO_INVALID_PAYLOAD,
    ERR_UPTO_INVALID_REQUIRED_AMOUNT,
    ERR_UPTO_INVALID_SCHEME,
    ERR_UPTO_NETWORK_MISMATCH,
    ERR_UPTO_SETTLEMENT_EXCEEDS_AMOUNT,
    ERR_UPTO_TRANSACTION_FAILED,
    ERR_UPTO_UNAUTHORIZED_FACILITATOR,
    PERMIT2_ADDRESS,
    SCHEME_UPTO,
    UPTO_PERMIT2_WITNESS_TYPES,
    X402_UPTO_PERMIT2_PROXY_ABI,
    X402_UPTO_PERMIT2_PROXY_ADDRESS,
    X402_UPTO_PERMIT2_PROXY_SETTLE_WITH_PERMIT_ABI,
)
from ..data_suffix import resolve_data_suffix  # noqa: E402
from ..erc6492 import parse_erc6492_signature  # noqa: E402

# Reuse exact's allowance verification, pending-settlement reconciliation, and settle error mapping
from ..exact.permit2_utils import (  # noqa: E402
    _split_eip2612_signature,
    _verify_permit2_allowance,
    reconcile_pending_permit2,
)
from ..settle_receipt import wait_for_receipt_and_build_response  # noqa: E402
from ..signer import FacilitatorEvmSigner  # noqa: E402
from ..types import (  # noqa: E402
    TypedDataField,
    UptoPermit2Payload,
)
from ..utils import (  # noqa: E402
    final_hash_from_two_request_send,
    get_evm_chain_id,
    hex_to_bytes,
    is_valid_tx_hash,
    normalize_address,
    truncate_error_message,
)
from ..verify import verify_typed_data_strict  # noqa: E402


def verify_upto_permit2(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | None = None,
    simulate: bool = True,
    simulation_amount: int | None = None,
) -> VerifyResponse:
    """Verify an upto Permit2 payment payload.

    simulation_amount: Charge to run the allowance, balance and simulation checks with.
        Defaults to requirements.amount. Settle passes the actual settlement amount, since
        the payer only needs to cover what is settled. A zero charge skips these checks.

    Verification cascade:
    1. Scheme check (must be "upto")
    2. Network check
    3. Spender check (must be x402UptoPermit2Proxy)
    4. Recipient check (witness.to must match requirements.pay_to)
    5. Facilitator check (witness.facilitator must match our address)
    6. Deadline check
    7. validAfter check
    8. Amount check (permitted.amount == requirements.amount)
    9. Token check
    10. Signature verification
    11. Allowance check (with extension fallbacks)
    12. Balance check
    """
    permit2_payload = UptoPermit2Payload.from_dict(payload.payload)
    payer = permit2_payload.permit2_authorization.from_address

    # 1. Scheme check (both payload and requirements must be "upto")
    if payload.accepted.scheme != SCHEME_UPTO or requirements.scheme != SCHEME_UPTO:
        return VerifyResponse(is_valid=False, invalid_reason=ERR_UPTO_INVALID_SCHEME, payer=payer)

    # 2. Network check
    if payload.accepted.network != requirements.network:
        return VerifyResponse(is_valid=False, invalid_reason=ERR_UPTO_NETWORK_MISMATCH, payer=payer)

    try:
        chain_id = get_evm_chain_id(str(requirements.network))
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_UPTO_FAILED_TO_GET_NETWORK_CONFIG, payer=payer
        )
    token_address = normalize_address(requirements.asset)

    # Start after network/asset are known; await after signature work so a failed
    # pre-check does not RPC or populate the positive cache.
    asset_check = start_asset_contract_check(signer, str(requirements.network), requirements.asset)

    # 3. Spender check
    try:
        spender_norm = normalize_address(permit2_payload.permit2_authorization.spender)
        proxy_norm = normalize_address(X402_UPTO_PERMIT2_PROXY_ADDRESS)
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_INVALID_SPENDER, payer=payer
        )

    if spender_norm != proxy_norm:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_INVALID_SPENDER, payer=payer
        )

    # 4. Recipient check
    try:
        witness_to = normalize_address(permit2_payload.permit2_authorization.witness.to)
        pay_to = normalize_address(requirements.pay_to)
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_RECIPIENT_MISMATCH, payer=payer
        )

    if witness_to != pay_to:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_RECIPIENT_MISMATCH, payer=payer
        )

    # 5. Facilitator check
    facilitator_addresses = signer.get_addresses()
    try:
        witness_facilitator = normalize_address(
            permit2_payload.permit2_authorization.witness.facilitator
        )
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_UPTO_FACILITATOR_MISMATCH, payer=payer
        )

    is_facilitator_match = any(
        normalize_address(addr) == witness_facilitator for addr in facilitator_addresses
    )
    if not is_facilitator_match:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_UPTO_FACILITATOR_MISMATCH, payer=payer
        )

    now = int(time.time())

    # 6-8. Parse numeric fields
    try:
        deadline_val = int(permit2_payload.permit2_authorization.deadline)
    except (ValueError, TypeError):
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_UPTO_INVALID_PAYLOAD,
            invalid_message="invalid deadline format",
            payer=payer,
        )
    try:
        valid_after_val = int(permit2_payload.permit2_authorization.witness.valid_after)
    except (ValueError, TypeError):
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_UPTO_INVALID_PAYLOAD,
            invalid_message="invalid validAfter format",
            payer=payer,
        )
    try:
        amount_val = int(permit2_payload.permit2_authorization.permitted.amount)
    except (ValueError, TypeError):
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_UPTO_INVALID_PAYLOAD,
            invalid_message="invalid permitted amount format",
            payer=payer,
        )
    try:
        required_amount = int(requirements.amount)
    except (ValueError, TypeError):
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_UPTO_INVALID_REQUIRED_AMOUNT,
            invalid_message="invalid required amount format",
            payer=payer,
        )

    # 6. Deadline check (6 second buffer)
    if deadline_val < now + 6:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_DEADLINE_EXPIRED, payer=payer
        )

    # 7. validAfter check
    if valid_after_val > now:
        return VerifyResponse(is_valid=False, invalid_reason=ERR_PERMIT2_NOT_YET_VALID, payer=payer)

    # 8. Amount check (permitted.amount == requirements.amount)
    if amount_val != required_amount:
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_PERMIT2_AMOUNT_MISMATCH,
            payer=payer,
        )

    # 9. Token check
    try:
        permitted_token = normalize_address(permit2_payload.permit2_authorization.permitted.token)
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_TOKEN_MISMATCH, payer=payer
        )

    if permitted_token != token_address:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_TOKEN_MISMATCH, payer=payer
        )

    # 10. Signature verification
    if not permit2_payload.signature:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_INVALID_SIGNATURE, payer=payer
        )

    # One payer code lookup serves the signature check and the deployed-contract fallback.
    # A lookup that fails is an RPC failure, not an invalid signature.
    try:
        payer_code = signer.get_code(payer)
    except Exception as e:
        logger.warning("Upto Permit2 verify: payer code lookup failed: %s", e)
        return VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_PERMIT2_FAILED_TO_VERIFY_SIGNATURE,
            invalid_message="payer signature lookup failed",
            payer=payer,
        )

    try:
        sig_bytes = hex_to_bytes(permit2_payload.signature)
        is_valid_sig = _verify_upto_permit2_signature(
            signer,
            payer,
            permit2_payload.permit2_authorization,
            chain_id,
            sig_bytes,
            code=payer_code,
        )
        if not is_valid_sig:
            # A deployed wallet's signature is left to the onchain call, which a zero
            # settlement never makes.
            if simulation_amount == 0 or len(payer_code) == 0:
                return VerifyResponse(
                    is_valid=False, invalid_reason=ERR_PERMIT2_INVALID_SIGNATURE, payer=payer
                )
    except Exception:
        return VerifyResponse(
            is_valid=False, invalid_reason=ERR_PERMIT2_INVALID_SIGNATURE, payer=payer
        )

    asset_reason = asset_check.await_result()
    if asset_reason:
        return VerifyResponse(is_valid=False, invalid_reason=asset_reason, payer=payer)

    # If simulation is disabled, skip allowance/balance/simulation checks (matches Go/TS).
    if not simulate or simulation_amount == 0:
        return VerifyResponse(is_valid=True, payer=payer)

    if simulation_amount is not None:
        requirements = requirements.model_copy(update={"amount": str(simulation_amount)})

    # 11. Allowance check (reuses exact's implementation which handles extension fallbacks)
    allowance_result = _verify_permit2_allowance(
        signer, payload, requirements, payer, token_address, context
    )
    if allowance_result is not None:
        return allowance_result

    # 12. Balance check
    try:
        balance = signer.read_contract(token_address, BALANCE_OF_ABI, "balanceOf", payer)
        if int(balance) < int(requirements.amount):
            return VerifyResponse(
                is_valid=False, invalid_reason=ERR_PERMIT2_INSUFFICIENT_BALANCE, payer=payer
            )
    except Exception:
        return VerifyResponse(is_valid=False, invalid_reason="balance_check_failed", payer=payer)

    simulation_result = _simulate_upto_verification(
        signer,
        payload,
        requirements,
        permit2_payload,
        token_address,
        payer,
        context,
    )
    if simulation_result is not None:
        return simulation_result

    return VerifyResponse(is_valid=True, payer=payer)


def _simulate_upto_settle(
    signer: FacilitatorEvmSigner,
    permit2_payload: UptoPermit2Payload,
    settlement_amount: int,
) -> bool:
    """Simulate x402UptoPermit2Proxy.settle(...) via eth_call."""
    try:
        permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
            _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
        )
        signer.read_contract(
            X402_UPTO_PERMIT2_PROXY_ADDRESS,
            X402_UPTO_PERMIT2_PROXY_ABI,
            "settle",
            permit_tuple,
            amount,
            owner_addr,
            witness_tuple,
            sig_bytes,
        )
        return True
    except Exception:
        return False


def _simulate_upto_settle_with_eip2612(
    signer: FacilitatorEvmSigner,
    permit2_payload: UptoPermit2Payload,
    eip2612_info: Any,
    settlement_amount: int,
) -> bool:
    """Simulate x402UptoPermit2Proxy.settleWithPermit(...) via eth_call."""
    try:
        permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
            _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
        )
        v, r, s = _split_eip2612_signature(eip2612_info.signature)
        permit2612_tuple = (
            int(eip2612_info.amount),
            int(eip2612_info.deadline),
            r,
            s,
            v,
        )
        signer.read_contract(
            X402_UPTO_PERMIT2_PROXY_ADDRESS,
            X402_UPTO_PERMIT2_PROXY_SETTLE_WITH_PERMIT_ABI,
            "settleWithPermit",
            permit2612_tuple,
            permit_tuple,
            amount,
            owner_addr,
            witness_tuple,
            sig_bytes,
        )
        return True
    except Exception:
        return False


def _diagnose_upto_simulation_failure(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    token_address: str,
    payer: str,
    context: FacilitatorContext | None,
) -> str:
    """Map failed settlement simulation to the most useful invalid reason."""
    try:
        balance = signer.read_contract(token_address, BALANCE_OF_ABI, "balanceOf", payer)
        if int(balance) < int(requirements.amount):
            return ERR_PERMIT2_INSUFFICIENT_BALANCE
    except Exception:
        return "balance_check_failed"

    allowance_result = _verify_permit2_allowance(
        signer, payload, requirements, payer, token_address, context
    )
    if allowance_result is not None:
        return allowance_result.invalid_reason

    return ERR_UPTO_TRANSACTION_FAILED


def _simulate_upto_verification(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    permit2_payload: UptoPermit2Payload,
    token_address: str,
    payer: str,
    context: FacilitatorContext | None,
) -> VerifyResponse | None:
    """Run settle-path simulations during verify for parity with Go/TS."""
    from ....extensions.eip2612_gas_sponsoring import (
        extract_eip2612_gas_sponsoring_info,
        validate_eip2612_permit_for_payment,
    )
    from ....extensions.erc20_approval_gas_sponsoring import (
        ERC20_APPROVAL_GAS_SPONSORING_KEY,
        Erc20ApprovalFacilitatorExtension,
        WriteContractCall,
        extract_erc20_approval_gas_sponsoring_info,
        validate_erc20_approval_for_payment,
    )

    settlement_amount = int(requirements.amount)

    eip2612_info = extract_eip2612_gas_sponsoring_info(payload)
    if eip2612_info is not None:
        reason = validate_eip2612_permit_for_payment(eip2612_info, payer, token_address)
        if reason:
            return VerifyResponse(is_valid=False, invalid_reason=reason, payer=payer)
        if not _simulate_upto_settle_with_eip2612(
            signer, permit2_payload, eip2612_info, settlement_amount
        ):
            return VerifyResponse(
                is_valid=False,
                invalid_reason=_diagnose_upto_simulation_failure(
                    signer, payload, requirements, token_address, payer, context
                ),
                payer=payer,
            )
        return None

    erc20_info = extract_erc20_approval_gas_sponsoring_info(payload)
    if erc20_info is not None and context is not None:
        ext = context.get_extension(ERC20_APPROVAL_GAS_SPONSORING_KEY)
        if isinstance(ext, Erc20ApprovalFacilitatorExtension):
            reason, _msg = validate_erc20_approval_for_payment(erc20_info, payer, token_address)
            if reason:
                return VerifyResponse(is_valid=False, invalid_reason=reason, payer=payer)

            extension_signer = ext.resolve_signer(str(payload.accepted.network))
            simulate_transactions = (
                getattr(extension_signer, "simulate_transactions", None)
                if extension_signer is not None
                else None
            )
            if callable(simulate_transactions):
                try:
                    permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
                        _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
                    )
                    simulated_ok = bool(
                        simulate_transactions(
                            [
                                erc20_info.signed_transaction,
                                WriteContractCall(
                                    address=X402_UPTO_PERMIT2_PROXY_ADDRESS,
                                    abi=X402_UPTO_PERMIT2_PROXY_ABI,
                                    function="settle",
                                    args=[
                                        permit_tuple,
                                        amount,
                                        owner_addr,
                                        witness_tuple,
                                        sig_bytes,
                                    ],
                                ),
                            ]
                        )
                    )
                except Exception:
                    simulated_ok = False
                if not simulated_ok:
                    return VerifyResponse(
                        is_valid=False,
                        invalid_reason=_diagnose_upto_simulation_failure(
                            signer, payload, requirements, token_address, payer, context
                        ),
                        payer=payer,
                    )
            # Without extension simulation support, allowance/field checks are the best check.
            return None

    if not _simulate_upto_settle(signer, permit2_payload, settlement_amount):
        return VerifyResponse(
            is_valid=False,
            invalid_reason=_diagnose_upto_simulation_failure(
                signer, payload, requirements, token_address, payer, context
            ),
            payer=payer,
        )

    return None


def settle_upto_permit2(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | None = None,
    simulate_in_settle: bool = False,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Settle an upto Permit2 payment on-chain.

    The settlement amount comes from requirements.amount (set by the resource server).
    It must be <= the authorized maximum (permit2_authorization.permitted.amount).

    pending_store: Optional store letting a retried settle for the same payload reconcile
        against an already-broadcast transaction instead of re-verifying and
        re-broadcasting (see settlement_pending).
    """
    from ....extensions.eip2612_gas_sponsoring import extract_eip2612_gas_sponsoring_info
    from ....extensions.erc20_approval_gas_sponsoring import (
        ERC20_APPROVAL_GAS_SPONSORING_KEY,
        Erc20ApprovalFacilitatorExtension,
        extract_erc20_approval_gas_sponsoring_info,
    )

    permit2_payload = UptoPermit2Payload.from_dict(payload.payload)
    payer = permit2_payload.permit2_authorization.from_address
    network = str(requirements.network)
    try:
        settlement_amount = int(requirements.amount)
        if settlement_amount < 0:
            raise ValueError("negative settlement amount")
    except (ValueError, TypeError):
        return SettleResponse(
            success=False,
            error_reason=ERR_UPTO_INVALID_PAYLOAD,
            error_message="invalid settlement amount",
            network=network,
            payer=payer,
            transaction="",
        )

    # Fast path: a prior settle attempt for this exact payload already broadcast a
    # transaction whose receipt wait failed (settlement_pending). Reconcile against it
    # instead of re-verifying/re-broadcasting. The resource server's retry resends the
    # identical requirements, so settlement_amount above still matches the original attempt.
    reconciled = reconcile_pending_permit2(
        signer,
        payload,
        context,
        pending_store,
        permit2_payload.signature,
        network,
        payer,
        ERR_UPTO_TRANSACTION_FAILED,
        amount=str(settlement_amount),
    )
    if reconciled is not None:
        return reconciled

    try:
        permitted_amount = int(permit2_payload.permit2_authorization.permitted.amount)
        if permitted_amount < 0:
            raise ValueError("negative permitted amount")
    except (ValueError, TypeError):
        return SettleResponse(
            success=False,
            error_reason=ERR_UPTO_INVALID_PAYLOAD,
            error_message="invalid permitted amount",
            network=network,
            payer=payer,
            transaction="",
        )

    # Guard: settlement amount must not exceed authorized maximum
    if settlement_amount > permitted_amount:
        return SettleResponse(
            success=False,
            error_reason=ERR_UPTO_SETTLEMENT_EXCEEDS_AMOUNT,
            network=network,
            payer=payer,
            transaction="",
        )

    # Re-verify the signed terms with permitted.amount (the authorized max), but check funds
    # and simulate with the settlement amount.
    verify_requirements = PaymentRequirements(
        scheme=requirements.scheme,
        network=requirements.network,
        asset=requirements.asset,
        amount=permit2_payload.permit2_authorization.permitted.amount,
        pay_to=requirements.pay_to,
        max_timeout_seconds=requirements.max_timeout_seconds,
        extra=requirements.extra,
    )

    verify_result = verify_upto_permit2(
        signer,
        payload,
        verify_requirements,
        context,
        simulate=simulate_in_settle,
        simulation_amount=settlement_amount,
    )
    if not verify_result.is_valid:
        return SettleResponse(
            success=False,
            error_reason=verify_result.invalid_reason,
            network=network,
            payer=payer,
            transaction="",
        )

    # Zero settlement — no on-chain tx needed
    if settlement_amount == 0:
        return SettleResponse(
            success=True,
            transaction="",
            network=network,
            payer=payer,
            amount="0",
        )

    # Resolved once and appended to whichever settlement calldata is broadcast.
    data_suffix = resolve_data_suffix(context, payload, requirements)

    # Branch: EIP-2612 gas sponsoring (atomic settleWithPermit)
    eip2612_info = extract_eip2612_gas_sponsoring_info(payload)
    if eip2612_info is not None:
        return _settle_upto_with_eip2612(
            signer,
            payload,
            permit2_payload,
            eip2612_info,
            settlement_amount,
            data_suffix=data_suffix,
            pending_store=pending_store,
        )

    # Branch: ERC-20 approval gas sponsoring
    erc20_info = extract_erc20_approval_gas_sponsoring_info(payload)
    if erc20_info is not None and context is not None:
        ext = context.get_extension(ERC20_APPROVAL_GAS_SPONSORING_KEY)
        if isinstance(ext, Erc20ApprovalFacilitatorExtension):
            extension_signer = ext.resolve_signer(str(payload.accepted.network))
            if extension_signer is not None:
                return _settle_upto_with_erc20_approval(
                    extension_signer,
                    payload,
                    permit2_payload,
                    erc20_info,
                    settlement_amount,
                    data_suffix=data_suffix,
                    pending_store=pending_store,
                )

    # Branch: standard settle
    return _settle_upto_direct(
        signer,
        payload,
        permit2_payload,
        settlement_amount,
        data_suffix=data_suffix,
        pending_store=pending_store,
    )


def _build_upto_permit2_settle_args(
    permit2_payload: UptoPermit2Payload,
    settlement_amount: int,
) -> tuple:
    """Build settle call arguments for the upto proxy.

    Returns (permit_tuple, amount, owner_addr, witness_tuple, sig_bytes).
    """
    sig_bytes = parse_erc6492_signature(
        hex_to_bytes(permit2_payload.signature or "")
    ).inner_signature
    permit_tuple = (
        (
            to_checksum_address(permit2_payload.permit2_authorization.permitted.token),
            int(permit2_payload.permit2_authorization.permitted.amount),
        ),
        int(permit2_payload.permit2_authorization.nonce),
        int(permit2_payload.permit2_authorization.deadline),
    )
    owner_addr = to_checksum_address(permit2_payload.permit2_authorization.from_address)
    witness_tuple = (
        to_checksum_address(permit2_payload.permit2_authorization.witness.to),
        to_checksum_address(permit2_payload.permit2_authorization.witness.facilitator),
        int(permit2_payload.permit2_authorization.witness.valid_after),
    )
    return permit_tuple, settlement_amount, owner_addr, witness_tuple, sig_bytes


def _settle_upto_direct(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    permit2_payload: UptoPermit2Payload,
    settlement_amount: int,
    data_suffix: str | None = None,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Standard upto Permit2 settle — allowance is already on-chain."""
    payer = permit2_payload.permit2_authorization.from_address
    network = str(payload.accepted.network)

    try:
        permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
            _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
        )

        tx_hash = signer.write_contract(
            X402_UPTO_PERMIT2_PROXY_ADDRESS,
            X402_UPTO_PERMIT2_PROXY_ABI,
            "settle",
            permit_tuple,
            amount,
            owner_addr,
            witness_tuple,
            sig_bytes,
            data_suffix=data_suffix,
        )

        return wait_for_receipt_and_build_response(
            signer,
            tx_hash,
            network,
            payer,
            failed_reason=ERR_UPTO_TRANSACTION_FAILED,
            amount=str(settlement_amount),
            pending_store=pending_store,
            pending_key=permit2_payload.signature,
        )

    except Exception as e:
        return _map_upto_settle_error(e, network, payer)


def _settle_upto_with_eip2612(
    signer: FacilitatorEvmSigner,
    payload: PaymentPayload,
    permit2_payload: UptoPermit2Payload,
    eip2612_info: Any,
    settlement_amount: int,
    data_suffix: str | None = None,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Settle via settleWithPermit — includes the EIP-2612 permit atomically."""
    payer = permit2_payload.permit2_authorization.from_address
    network = str(payload.accepted.network)

    try:
        permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
            _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
        )

        v, r, s = _split_eip2612_signature(eip2612_info.signature)

        permit2612_tuple = (
            int(eip2612_info.amount),
            int(eip2612_info.deadline),
            r,
            s,
            v,
        )

        tx_hash = signer.write_contract(
            X402_UPTO_PERMIT2_PROXY_ADDRESS,
            X402_UPTO_PERMIT2_PROXY_SETTLE_WITH_PERMIT_ABI,
            "settleWithPermit",
            permit2612_tuple,
            permit_tuple,
            amount,
            owner_addr,
            witness_tuple,
            sig_bytes,
            data_suffix=data_suffix,
        )

        return wait_for_receipt_and_build_response(
            signer,
            tx_hash,
            network,
            payer,
            failed_reason=ERR_UPTO_TRANSACTION_FAILED,
            amount=str(settlement_amount),
            pending_store=pending_store,
            pending_key=permit2_payload.signature,
        )

    except Exception as e:
        return _map_upto_settle_error(e, network, payer)


def _settle_upto_with_erc20_approval(
    extension_signer: Any,
    payload: PaymentPayload,
    permit2_payload: UptoPermit2Payload,
    erc20_info: Any,
    settlement_amount: int,
    data_suffix: str | None = None,
    pending_store: PendingSettlementStore | None = None,
) -> SettleResponse:
    """Settle via extension signer's send_transactions (approval + settle)."""
    payer = permit2_payload.permit2_authorization.from_address
    network = str(payload.accepted.network)

    try:
        permit_tuple, amount, owner_addr, witness_tuple, sig_bytes = (
            _build_upto_permit2_settle_args(permit2_payload, settlement_amount)
        )

        from ....extensions.erc20_approval_gas_sponsoring.types import WriteContractCall

        tx_hashes = extension_signer.send_transactions(
            [
                erc20_info.signed_transaction,
                WriteContractCall(
                    address=X402_UPTO_PERMIT2_PROXY_ADDRESS,
                    abi=X402_UPTO_PERMIT2_PROXY_ABI,
                    function="settle",
                    args=[permit_tuple, amount, owner_addr, witness_tuple, sig_bytes],
                    data_suffix=data_suffix,
                ),
            ]
        )

        settle_tx_hash = final_hash_from_two_request_send(tx_hashes)
        if settle_tx_hash is None or not is_valid_tx_hash(settle_tx_hash):
            raise RuntimeError(
                f"{ERR_ERC20_APPROVAL_TX_FAILED}: extension signer returned no valid settlement transaction hash"
            )

        return wait_for_receipt_and_build_response(
            extension_signer,
            settle_tx_hash,
            network,
            payer,
            failed_reason=ERR_UPTO_TRANSACTION_FAILED,
            amount=str(settlement_amount),
            pending_store=pending_store,
            pending_key=permit2_payload.signature,
        )

    except Exception as e:
        return _map_upto_settle_error(e, network, payer)


def _build_upto_permit2_typed_data(
    permit2_authorization,
    chain_id: int,
) -> tuple[dict[str, Any], dict[str, list[TypedDataField]], str, dict[str, Any]]:
    """Build EIP-712 typed data for upto Permit2 signature verification."""
    domain_dict: dict[str, Any] = {
        "name": "Permit2",
        "chainId": chain_id,
        "verifyingContract": PERMIT2_ADDRESS,
    }

    message = {
        "permitted": {
            "token": permit2_authorization.permitted.token,
            "amount": int(permit2_authorization.permitted.amount),
        },
        "spender": permit2_authorization.spender,
        "nonce": int(permit2_authorization.nonce),
        "deadline": int(permit2_authorization.deadline),
        "witness": {
            "to": permit2_authorization.witness.to,
            "facilitator": permit2_authorization.witness.facilitator,
            "validAfter": int(permit2_authorization.witness.valid_after),
        },
    }

    typed_fields: dict[str, list[TypedDataField]] = {
        type_name: [TypedDataField(name=f["name"], type=f["type"]) for f in fields]
        for type_name, fields in UPTO_PERMIT2_WITNESS_TYPES.items()
    }

    return domain_dict, typed_fields, "PermitWitnessTransferFrom", message


def _verify_upto_permit2_signature(
    signer: FacilitatorEvmSigner,
    payer: str,
    permit2_authorization,
    chain_id: int,
    signature: bytes,
    code: bytes | None = None,
) -> bool:
    """Verify an upto Permit2 EIP-712 signature, reusing ``code`` when the caller already fetched it."""
    domain_dict, typed_fields, primary_type, message = _build_upto_permit2_typed_data(
        permit2_authorization, chain_id
    )

    # Uses the strict primitive that mirrors on-chain SignatureChecker (code-routed, no ECDSA fallback).
    return verify_typed_data_strict(
        signer,
        payer,
        domain_dict,  # type: ignore[arg-type]
        typed_fields,
        primary_type,
        message,
        signature,
        code=code,
    )


def _map_upto_settle_error(error: Exception, network: str, payer: str) -> SettleResponse:
    """Map contract revert errors to structured SettleResponse."""
    error_msg = str(error)
    if "Permit2612AmountMismatch" in error_msg:
        error_reason = "permit2_2612_amount_mismatch"
    elif "InvalidAmount" in error_msg:
        error_reason = "permit2_invalid_amount"
    elif "AmountExceedsPermitted" in error_msg:
        error_reason = ERR_UPTO_AMOUNT_EXCEEDS_PERMITTED
    elif "UnauthorizedFacilitator" in error_msg:
        error_reason = ERR_UPTO_UNAUTHORIZED_FACILITATOR
    elif "InvalidDestination" in error_msg:
        error_reason = ERR_PERMIT2_INVALID_DESTINATION
    elif "InvalidOwner" in error_msg:
        error_reason = ERR_PERMIT2_INVALID_OWNER
    elif "PaymentTooEarly" in error_msg:
        error_reason = "permit2_payment_too_early"
    elif "InvalidSignature" in error_msg or "SignatureExpired" in error_msg:
        error_reason = ERR_PERMIT2_INVALID_SIGNATURE
    elif "InvalidNonce" in error_msg:
        error_reason = "permit2_invalid_nonce"
    elif ERR_ERC20_APPROVAL_TX_FAILED in error_msg:
        error_reason = ERR_ERC20_APPROVAL_BROADCAST_FAILED
    else:
        error_reason = ERR_UPTO_TRANSACTION_FAILED

    return SettleResponse(
        success=False,
        error_reason=error_reason,
        error_message=truncate_error_message(error_msg),
        network=network,
        payer=payer,
        transaction="",
    )
