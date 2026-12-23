"""Shared EIP-3009 helpers for exact EVM facilitators."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from eth_keys.constants import SECPK1_N

from ..constants import (
    AUTHORIZATION_STATE_ABI,
    BALANCE_OF_ABI,
    ERR_EIP3009_NOT_SUPPORTED,
    ERR_FACILITATOR_INSUFFICIENT_BALANCE,
    ERR_INSUFFICIENT_BALANCE,
    ERR_INVALID_SIGNATURE,
    ERR_NONCE_ALREADY_USED,
    ERR_TOKEN_NAME_MISMATCH,
    ERR_TOKEN_VERSION_MISMATCH,
    ERR_TRANSACTION_FAILED,
    ERR_TRANSACTION_SIMULATION_FAILED,
    ERR_VALID_AFTER_FUTURE,
    ERR_VALID_BEFORE_EXPIRED,
    FUNCTION_TRANSFER_WITH_AUTHORIZATION,
    NAME_ABI,
    TRANSFER_WITH_AUTHORIZATION_BYTES_ABI,
    TRANSFER_WITH_AUTHORIZATION_VRS_ABI,
    VERSION_ABI,
)
from ..data_suffix import append_data_suffix
from ..eip712 import hash_eip3009_authorization
from ..erc6492 import has_deployment_info
from ..multicall import MulticallCall, encode_contract_call, multicall
from ..signer import FacilitatorEvmSigner
from ..types import ERC6492SignatureData, ExactEIP3009Authorization
from ..utils import bytes_to_hex, hex_to_bytes, normalize_address
from ..verify import check_universal_signature_with_code, verify_universal_signature_with_code

# keccak256("Transfer(address,address,uint256)")
ERC20_TRANSFER_EVENT_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"


@dataclass
class ParsedEIP3009Authorization:
    """Parsed authorization values ready for contract calls."""

    from_address: str
    to: str
    value: int
    valid_after: int
    valid_before: int
    nonce: bytes


@dataclass
class EIP3009SignatureClassification:
    """How the facilitator should treat a signature before simulation."""

    valid: bool
    is_smart_wallet: bool
    is_undeployed: bool
    sig_data: ERC6492SignatureData
    signature_rejected: bool = False


def is_canonical_ecdsa_signature(signature: bytes) -> bool:
    """Return whether a 65-byte signature has a low s value (s <= n/2, EIP-2)."""
    if len(signature) != 65:
        return False
    s = int.from_bytes(signature[32:64], "big")
    return s <= SECPK1_N // 2


def is_plain_non_canonical_ecdsa_signature(signature: bytes, payer_deployed: bool) -> bool:
    """Return whether signature is a high-s plain EOA signature.

    Only a 65-byte signature from a payer with no bytecode qualifies.
    """
    if len(signature) != 65 or is_canonical_ecdsa_signature(signature):
        return False
    return not payer_deployed


def parse_eip3009_authorization(
    authorization: ExactEIP3009Authorization,
) -> ParsedEIP3009Authorization:
    """Parse string-encoded authorization fields into contract-call values."""
    nonce = hex_to_bytes(authorization.nonce)
    if len(nonce) != 32:
        raise ValueError(f"invalid nonce length: got {len(nonce)} bytes, want 32")

    return ParsedEIP3009Authorization(
        from_address=authorization.from_address,
        to=authorization.to,
        value=int(authorization.value),
        valid_after=int(authorization.valid_after),
        valid_before=int(authorization.valid_before),
        nonce=nonce,
    )


def classify_eip3009_signature(
    signer: FacilitatorEvmSigner,
    authorization: ExactEIP3009Authorization,
    signature: bytes,
    chain_id: int,
    token_address: str,
    token_name: str,
    token_version: str,
    payer_code: bytes,
    *,
    distinguish_reads: bool = False,
) -> EIP3009SignatureClassification:
    """Classify the signature before deciding whether simulation may rescue it."""
    digest = hash_eip3009_authorization(
        authorization,
        chain_id,
        token_address,
        token_name,
        token_version,
    )
    signature_rejected = False
    if distinguish_reads:
        valid, sig_data, signature_rejected = check_universal_signature_with_code(
            signer,
            authorization.from_address,
            digest,
            signature,
            payer_code,
            allow_undeployed=True,
        )
    else:
        valid, sig_data = verify_universal_signature_with_code(
            signer,
            authorization.from_address,
            digest,
            signature,
            payer_code,
            allow_undeployed=True,
        )

    is_smart_wallet = has_deployment_info(sig_data) or len(sig_data.inner_signature) != 65
    if valid:
        return EIP3009SignatureClassification(
            valid=True,
            is_smart_wallet=is_smart_wallet,
            is_undeployed=False,
            sig_data=sig_data,
            signature_rejected=False,
        )

    if sig_data.code_deployed:
        return EIP3009SignatureClassification(
            valid=False,
            is_smart_wallet=True,
            is_undeployed=False,
            sig_data=sig_data,
            signature_rejected=signature_rejected,
        )

    if has_deployment_info(sig_data):
        return EIP3009SignatureClassification(
            valid=False,
            is_smart_wallet=True,
            is_undeployed=True,
            sig_data=sig_data,
            signature_rejected=signature_rejected,
        )

    return EIP3009SignatureClassification(
        valid=False,
        is_smart_wallet=is_smart_wallet,
        is_undeployed=is_smart_wallet,
        sig_data=sig_data,
        signature_rejected=signature_rejected,
    )


def simulate_eip3009_transfer(
    signer: FacilitatorEvmSigner,
    token_address: str,
    parsed: ParsedEIP3009Authorization,
    sig_data: ERC6492SignatureData,
) -> bool:
    """Simulate `transferWithAuthorization` and return whether it succeeds."""
    return simulate_eip3009_transfer_result(signer, token_address, parsed, sig_data)[0]


def simulate_eip3009_transfer_result(
    signer: FacilitatorEvmSigner,
    token_address: str,
    parsed: ParsedEIP3009Authorization,
    sig_data: ERC6492SignatureData,
) -> tuple[bool, Exception | None]:
    """Like `simulate_eip3009_transfer` but also returns the raised exception (if any).

    Lets callers distinguish a contract revert from a transport/RPC failure (see
    `is_contract_revert`). Returns `(ok, error)` where `error` is populated only when the
    underlying `eth_call` raised.
    """
    if has_deployment_info(sig_data):
        transfer_calldata = encode_contract_call(
            TRANSFER_WITH_AUTHORIZATION_BYTES_ABI,
            FUNCTION_TRANSFER_WITH_AUTHORIZATION,
            parsed.from_address,
            parsed.to,
            parsed.value,
            parsed.valid_after,
            parsed.valid_before,
            parsed.nonce,
            sig_data.inner_signature,
        )
        try:
            results = multicall(
                signer,
                [
                    MulticallCall(
                        address=bytes_to_hex(sig_data.factory),
                        call_data=sig_data.factory_calldata,
                    ),
                    MulticallCall(address=token_address, call_data=transfer_calldata),
                ],
            )
        except Exception as e:
            return (False, e)
        if len(results) >= 2 and results[1].success:
            return (True, None)
        # Surface the transfer sub-call's revert (decoded by multicall) so the caller can
        # report the concrete reason rather than a generic simulation-failed code.
        transfer_error = results[1].error if len(results) >= 2 else None
        return (False, transfer_error)

    if len(sig_data.inner_signature) == 65:
        v, r, s = _split_signature_parts(sig_data.inner_signature)
        try:
            signer.read_contract(
                token_address,
                TRANSFER_WITH_AUTHORIZATION_VRS_ABI,
                FUNCTION_TRANSFER_WITH_AUTHORIZATION,
                parsed.from_address,
                parsed.to,
                parsed.value,
                parsed.valid_after,
                parsed.valid_before,
                parsed.nonce,
                v,
                r,
                s,
            )
        except Exception as e:
            return (False, e)
        return (True, None)

    try:
        signer.read_contract(
            token_address,
            TRANSFER_WITH_AUTHORIZATION_BYTES_ABI,
            FUNCTION_TRANSFER_WITH_AUTHORIZATION,
            parsed.from_address,
            parsed.to,
            parsed.value,
            parsed.valid_after,
            parsed.valid_before,
            parsed.nonce,
            sig_data.inner_signature,
        )
    except Exception as e:
        return (False, e)
    return (True, None)


def diagnose_eip3009_simulation_failure(
    signer: FacilitatorEvmSigner,
    token_address: str,
    authorization: ExactEIP3009Authorization,
    required_amount: int,
    token_name: str,
    token_version: str,
) -> str:
    """Map a failed transfer simulation to the most specific invalid reason."""
    try:
        results = multicall(
            signer,
            [
                MulticallCall(
                    address=token_address,
                    abi=BALANCE_OF_ABI,
                    function_name="balanceOf",
                    args=(authorization.from_address,),
                ),
                MulticallCall(address=token_address, abi=NAME_ABI, function_name="name"),
                MulticallCall(
                    address=token_address,
                    abi=VERSION_ABI,
                    function_name="version",
                ),
                MulticallCall(
                    address=token_address,
                    abi=AUTHORIZATION_STATE_ABI,
                    function_name="authorizationState",
                    args=(authorization.from_address, hex_to_bytes(authorization.nonce)),
                ),
            ],
        )
    except Exception:
        return ERR_TRANSACTION_SIMULATION_FAILED

    if len(results) < 4:
        return ERR_TRANSACTION_SIMULATION_FAILED

    authorization_state = results[3]
    if not authorization_state.success:
        return ERR_EIP3009_NOT_SUPPORTED
    if bool(authorization_state.result):
        return ERR_NONCE_ALREADY_USED

    name_result = results[1]
    if token_name and name_result.success and isinstance(name_result.result, str):
        if name_result.result != token_name:
            return ERR_TOKEN_NAME_MISMATCH

    version_result = results[2]
    if token_version and version_result.success and isinstance(version_result.result, str):
        if version_result.result != token_version:
            return ERR_TOKEN_VERSION_MISMATCH

    balance_result = results[0]
    if balance_result.success:
        try:
            if int(balance_result.result) < required_amount:
                return ERR_INSUFFICIENT_BALANCE
        except (TypeError, ValueError):
            pass

    return ERR_TRANSACTION_SIMULATION_FAILED


def _log_field(log: object, key: str) -> object:
    if isinstance(log, dict):
        return log.get(key)
    return getattr(log, key, None)


def _as_hex(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return "0x" + value.hex()
    text = str(value)
    return text if text.startswith("0x") else "0x" + text


def _topic_to_address(topic: object) -> str:
    hex_topic = _as_hex(topic).lower().removeprefix("0x")
    if len(hex_topic) < 40:
        raise ValueError(f"invalid address topic: {topic!r}")
    return normalize_address("0x" + hex_topic[-40:])


def verify_eip3009_transfer_event(
    logs: list[object] | None,
    token_address: str,
    *,
    from_address: str,
    to: str,
    value: int,
) -> bool:
    """Return True when receipt logs contain the expected ERC-20 Transfer."""
    if not logs:
        return False

    expected_token = normalize_address(token_address)
    expected_from = normalize_address(from_address)
    expected_to = normalize_address(to)
    expected_value = int(value)
    expected_topic = ERC20_TRANSFER_EVENT_TOPIC.lower()

    for log in logs:
        try:
            log_address = normalize_address(str(_log_field(log, "address")))
        except Exception:
            continue
        if log_address != expected_token:
            continue

        topics = _log_field(log, "topics") or []
        if len(topics) != 3:
            continue
        if _as_hex(topics[0]).lower() != expected_topic:
            continue

        data = _as_hex(_log_field(log, "data"))
        data_hex = data.lower().removeprefix("0x")
        if len(data_hex) < 64:
            continue
        try:
            log_value = int(data_hex[-64:], 16)
            log_from = _topic_to_address(topics[1])
            log_to = _topic_to_address(topics[2])
        except Exception:
            continue

        if log_from == expected_from and log_to == expected_to and log_value == expected_value:
            return True

    return False


def parse_eip3009_transfer_error(error: Exception) -> str:
    """Map an EIP-3009 contract revert to a specific error code.

    Falls back to ERR_TRANSACTION_FAILED when the revert reason is unknown.
    """
    msg = str(error).lower()
    if "authorization is expired" in msg or "authorizationexpired" in msg:
        return ERR_VALID_BEFORE_EXPIRED
    if "authorization is not yet valid" in msg or "authorizationnotyetvalid" in msg:
        return ERR_VALID_AFTER_FUTURE
    if (
        "authorization is used" in msg
        or "authorizationalreadyused" in msg
        or "authorizationusedorcanceled" in msg
    ):
        return ERR_NONCE_ALREADY_USED
    # The node rejects the transaction at broadcast with "insufficient funds for gas * price +
    # value" when the facilitator's native balance cannot pay for gas. Only this explicit
    # native-gas message is mapped: "gas required exceeds allowance (N)" from eth_estimateGas
    # can also mean the node's RPC gas cap, and "insufficient funds for transfer" is not about
    # gas, so neither establishes the facilitator's balance.
    if "insufficient funds for gas" in msg:
        return ERR_FACILITATOR_INSUFFICIENT_BALANCE
    if "transfer amount exceeds balance" in msg or "erc20insufficientbalance" in msg:
        return ERR_INSUFFICIENT_BALANCE
    if (
        "invalid signature" in msg
        or "signermismatch" in msg
        or "invalidsignaturev" in msg
        or "invalidsignatures" in msg
    ):
        return ERR_INVALID_SIGNATURE
    return ERR_TRANSACTION_FAILED


def _transfer_with_authorization_call(
    parsed: ParsedEIP3009Authorization,
    sig_data: ERC6492SignatureData,
) -> tuple[list[dict[str, Any]], tuple[Any, ...]]:
    """Pick the `transferWithAuthorization` overload and its arguments for a signature."""
    authorization = (
        parsed.from_address,
        parsed.to,
        parsed.value,
        parsed.valid_after,
        parsed.valid_before,
        parsed.nonce,
    )
    if len(sig_data.inner_signature) == 65:
        return (
            TRANSFER_WITH_AUTHORIZATION_VRS_ABI,
            (*authorization, *_split_signature_parts(sig_data.inner_signature)),
        )
    return (TRANSFER_WITH_AUTHORIZATION_BYTES_ABI, (*authorization, sig_data.inner_signature))


def execute_transfer_with_authorization(
    signer: FacilitatorEvmSigner,
    token_address: str,
    parsed: ParsedEIP3009Authorization,
    sig_data: ERC6492SignatureData,
    *,
    data_suffix: str | None = None,
) -> str:
    """Execute `transferWithAuthorization` using the correct ABI overload."""
    abi, args = _transfer_with_authorization_call(parsed, sig_data)
    return signer.write_contract(
        token_address,
        abi,
        FUNCTION_TRANSFER_WITH_AUTHORIZATION,
        *args,
        data_suffix=data_suffix,
    )


def facilitator_cannot_cover_transfer_gas(
    signer: FacilitatorEvmSigner,
    token_address: str,
    parsed: ParsedEIP3009Authorization,
    sig_data: ERC6492SignatureData,
    *,
    data_suffix: str | None = None,
) -> bool:
    """Report whether the relayer's native balance is below an uncapped estimate of the transfer gas.

    False for a signer without the gas reads of `FacilitatorEvmSignerWithGasReads`, and when
    the estimate reverts or a read fails: neither proves a shortfall. Also false unless the
    signer reports exactly one address: `write_contract` does not say which address sent, so
    with several the balance of one says nothing about the broadcast that failed. The fee is
    sampled after the failed broadcast.

    A signer that sends with a fixed gas limit, such as `FacilitatorWeb3Signer` (500,000 by
    default), exposes it as an int `gas_limit`. The node then needs the balance to cover that
    limit at `maxFeePerGas`, not just the gas the transfer uses, so the larger of the estimate
    and the limit is compared. Without `gas_limit`, the estimate is compared.
    """
    estimate_call_gas = getattr(signer, "estimate_call_gas", None)
    get_native_balance = getattr(signer, "get_native_balance", None)
    estimate_fees_per_gas = getattr(signer, "estimate_fees_per_gas", None)
    if not (
        callable(estimate_call_gas)
        and callable(get_native_balance)
        and callable(estimate_fees_per_gas)
    ):
        return False

    try:
        addresses = signer.get_addresses()
        if len(addresses) != 1:
            return False
        relayer = addresses[0]

        # The same call the broadcast made, so the estimate answers for that transaction.
        abi, args = _transfer_with_authorization_call(parsed, sig_data)
        calldata = encode_contract_call(abi, FUNCTION_TRANSFER_WITH_AUTHORIZATION, *args)
        calldata = hex_to_bytes(append_data_suffix(bytes_to_hex(calldata), data_suffix))

        gas = estimate_call_gas(relayer, token_address, calldata)
        gas_limit = getattr(signer, "gas_limit", None)
        if isinstance(gas_limit, int) and not isinstance(gas_limit, bool):
            gas = max(gas, gas_limit)
        max_fee_per_gas, _ = estimate_fees_per_gas()
        balance = get_native_balance(relayer)
        return bool(balance < gas * max_fee_per_gas)
    except Exception:
        # The uncapped call reverted, or the balance or fee read failed.
        return False


def _split_signature_parts(signature: bytes) -> tuple[int, bytes, bytes]:
    if len(signature) != 65:
        raise ValueError(f"invalid ECDSA signature length: expected 65, got {len(signature)}")

    v = signature[64]
    if v in (0, 1):
        v += 27
    return (v, signature[:32], signature[32:64])
