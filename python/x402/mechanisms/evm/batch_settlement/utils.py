"""EIP-712 utilities for the batch-settlement EVM scheme."""

from __future__ import annotations

import re
from typing import Any

try:
    from eth_account.messages import encode_typed_data
    from eth_keys.constants import SECPK1_N
    from eth_utils import keccak, to_checksum_address
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from ..utils import get_evm_chain_id
from .constants import (
    BATCH_SETTLEMENT_ADDRESS,
    BATCH_SETTLEMENT_DOMAIN_NAME,
    BATCH_SETTLEMENT_DOMAIN_VERSION,
    CHANNEL_CONFIG_TYPES,
)
from .errors import ERR_CHANNEL_ID_MISMATCH, ERR_INVALID_CHANNEL_ID
from .types import ChannelConfig

# Canonical bytes32 channel id: 0x followed by exactly 64 hex digits.
_CHANNEL_ID_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
_HEX_RE = re.compile(r"^0x[0-9a-fA-F]+$")

# Low 96 bits of a left-padded channel salt (12-byte channel index).
_UINT96_MASK = (1 << 96) - 1

# Caller-supplied channel discriminator. Prefer a small index (0, 1, 2); a full
# bytes32 hex value is still accepted for compatibility.
ChannelSalt = int | str


def normalize_channel_salt(salt: ChannelSalt) -> str:
    """Left-pad a channel index or hex salt to a 0x-prefixed bytes32 string."""
    if isinstance(salt, bool):
        raise ValueError("salt must be a non-negative integer or 0x-prefixed hex value")
    if isinstance(salt, int):
        if salt < 0 or salt >= 1 << 256:
            raise ValueError("salt must be a non-negative integer that fits in 32 bytes")
        value = salt
    elif isinstance(salt, str) and _HEX_RE.fullmatch(salt):
        value = int(salt, 16)
        if value >= 1 << 256:
            raise ValueError("salt must fit in 32 bytes")
    else:
        raise ValueError("salt must be a 0x-prefixed hex value")
    return "0x" + value.to_bytes(32, "big").hex()


def pack_refund_authorizer_salt(entropy: str, refund_authorizer: str) -> str:
    """Pack ``ChannelConfig.salt`` as ``bytes12(entropy) || bytes20(refundAuthorizer)``.

    When the high 12 bytes of ``entropy`` are zero (left-padded 0, 1, 2, ...), the
    entropy is its low 96 bits so incrementing the salt opens distinct channels.
    Otherwise the first 12 bytes are kept (full bytes32 / random-salt compat).
    Changing ``refund_authorizer`` changes the salt and therefore the channel id.
    """
    padded = bytes.fromhex(normalize_channel_salt(entropy)[2:])
    high12 = padded[:12]
    if int.from_bytes(high12, "big") == 0:
        entropy12 = (int.from_bytes(padded, "big") & _UINT96_MASK).to_bytes(12, "big")
    else:
        entropy12 = high12
    authorizer = bytes.fromhex(to_checksum_address(refund_authorizer)[2:])
    return "0x" + (entropy12 + authorizer).hex()


def unpack_refund_authorizer(salt: str) -> str:
    """Return the checksummed refund-authorizer address packed into a channel salt."""
    return to_checksum_address("0x" + coerce_bytes32(salt)[12:].hex())


def is_onchain_state_fresh(
    onchain_synced_at: int | None,
    withdraw_requested_at: int,
    ttl_ms: int,
    now_ms: int,
) -> bool:
    """Whether cached onchain channel fields are still within the freshness window.

    A pending withdrawal is never fresh: ``finalizeWithdraw`` can lower the balance
    once ``withdrawDelay`` elapses, which may be before the TTL does.
    """
    if ttl_ms <= 0 or withdraw_requested_at != 0:
        return False
    return onchain_synced_at is not None and now_ms - onchain_synced_at <= ttl_ms


def is_canonical_channel_id(value: object) -> bool:
    """Return True when value is a canonical `0x` + 64-hex-digit channel id."""
    return isinstance(value, str) and _CHANNEL_ID_RE.fullmatch(value) is not None


def normalize_channel_id(channel_id: str) -> str:
    """Validate canonical bytes32 form and return lowercase.

    Raises:
        ValueError: When `channel_id` is not canonical. The message is the stable
            error code only — untrusted input is never echoed.
    """
    if not is_canonical_channel_id(channel_id):
        raise ValueError(ERR_INVALID_CHANNEL_ID)
    return channel_id.lower()


def channel_id_binding_error(
    config: ChannelConfig,
    claimed_channel_id: str,
    network_or_chain_id: str | int,
) -> str | None:
    """Bind a claimed channel id to a channel config and network.

    Returns:
        `ERR_INVALID_CHANNEL_ID` or `ERR_CHANNEL_ID_MISMATCH`, or None when valid.
    """
    if not is_canonical_channel_id(claimed_channel_id):
        return ERR_INVALID_CHANNEL_ID
    computed = compute_channel_id(config, network_or_chain_id)
    if computed.lower() != claimed_channel_id.lower():
        return ERR_CHANNEL_ID_MISMATCH
    return None


def is_contract_recoverable_signature(signature: bytes) -> bool:
    """Whether x402BatchSettlement's ECDSA recovery accepts this signature."""
    return (
        len(signature) == 65
        and int.from_bytes(signature[32:64], "big") <= SECPK1_N // 2
        and signature[64] in (27, 28)
    )


def get_batch_settlement_eip712_domain(chain_id: int) -> dict[str, Any]:
    """Return the EIP-712 domain for a given chain.

    Args:
        chain_id: Numeric EVM chain id.

    Returns:
        Dict with `name`, `version`, `chainId`, `verifyingContract`.
    """
    return {
        "name": BATCH_SETTLEMENT_DOMAIN_NAME,
        "version": BATCH_SETTLEMENT_DOMAIN_VERSION,
        "chainId": chain_id,
        "verifyingContract": to_checksum_address(BATCH_SETTLEMENT_ADDRESS),
    }


def _resolve_chain_id(network_or_chain_id: str | int) -> int:
    if isinstance(network_or_chain_id, int):
        return network_or_chain_id
    return get_evm_chain_id(network_or_chain_id)


def _channel_config_message(config: ChannelConfig) -> dict[str, Any]:
    return {
        "payer": to_checksum_address(config.payer),
        "payerAuthorizer": to_checksum_address(config.payer_authorizer)
        if int(config.payer_authorizer, 16) != 0
        else "0x0000000000000000000000000000000000000000",
        "receiver": to_checksum_address(config.receiver),
        "receiverAuthorizer": to_checksum_address(config.receiver_authorizer),
        "token": to_checksum_address(config.token),
        "withdrawDelay": int(config.withdraw_delay),
        "salt": coerce_bytes32(config.salt),
    }


def coerce_bytes32(value: str | bytes) -> bytes:
    """Validate and decode a bytes32 input."""
    if isinstance(value, bytes):
        if len(value) != 32:
            raise ValueError(f"bytes32 must be 32 bytes, got {len(value)}")
        return value
    raw = value.removeprefix("0x")
    if len(raw) != 64:
        raise ValueError(f"bytes32 hex must be 64 chars, got {len(raw)}")
    return bytes.fromhex(raw)


def compute_channel_id(config: ChannelConfig, network_or_chain_id: str | int) -> str:
    """Compute the chain-bound channel id for a `ChannelConfig`.

    Args:
        config: Immutable channel configuration.
        network_or_chain_id: CAIP-2 network identifier or numeric chain id.

    Returns:
        0x-prefixed bytes32 channel id.
    """
    chain_id = _resolve_chain_id(network_or_chain_id)
    domain = get_batch_settlement_eip712_domain(chain_id)
    message = _channel_config_message(config)

    signable = encode_typed_data(
        domain_data=domain,
        message_types=CHANNEL_CONFIG_TYPES,
        message_data=message,
    )
    # SignableMessage: .version = b"\x01", .header = domainSeparator, .body = structHash.
    # EIP-712 digest is keccak(0x19 || 0x01 || domainSeparator || structHash).
    digest = keccak(b"\x19" + signable.version + signable.header + signable.body)
    return "0x" + digest.hex()


def channel_config_to_signing_message(config: ChannelConfig) -> dict[str, Any]:
    """Public helper exposing the EIP-712 message form of a ChannelConfig."""
    return _channel_config_message(config)


__all__ = [
    "ChannelSalt",
    "is_onchain_state_fresh",
    "normalize_channel_salt",
    "pack_refund_authorizer_salt",
    "unpack_refund_authorizer",
    "get_batch_settlement_eip712_domain",
    "compute_channel_id",
    "channel_config_to_signing_message",
    "coerce_bytes32",
    "is_canonical_channel_id",
    "is_contract_recoverable_signature",
    "normalize_channel_id",
    "channel_id_binding_error",
]
