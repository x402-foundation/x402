"""Client-side public API for the batch-settlement EVM scheme."""

from ..attestation import ClaimAttestation, ClaimAttestationRow, decode_claim_attestation
from ..charge_counts import (
    CHARGE_COUNTS_METADATA_KEY,
    ChargeCountsMetadata,
    charge_counts_metadata,
    parse_charge_counts_metadata,
)
from ..utils import ChannelSalt, compute_channel_id, normalize_channel_salt
from .channel import (
    BatchSettlementClientDeps,
    ChannelSettleLocal,
    build_channel_config,
    get_channel,
    has_channel,
    process_payment_response,
    read_channel_balance_and_total_claimed,
    recover_channel,
    update_channel_after_refund,
    update_channel_from_settle,
)
from .config import (
    BatchSettlementDepositPolicy,
    BatchSettlementDepositStrategy,
    BatchSettlementDepositStrategyContext,
    BatchSettlementEvmSchemeOptions,
    ResolvedClientOptions,
    apply_max_deposit,
    deposit_amount_for_request,
    is_batch_settlement_evm_scheme_options,
    max_deposit_from_spend_cap,
    parse_announced_min_deposit,
    resolve_client_options,
    validate_deposit_policy,
)
from .eip3009 import create_batch_settlement_eip3009_deposit_payload
from .file_storage import FileChannelStorageOptions, FileClientChannelStorage
from .hooks import create_batch_settlement_client_hooks
from .permit2 import create_batch_settlement_permit2_deposit_payload
from .recovery import (
    process_corrective_payment_required,
    recover_from_onchain_state,
    recover_from_signature,
)
from .refund import RefundOptions, refund_channel
from .scheme import BatchSettlementEvmScheme
from .storage import (
    BatchSettlementClientContext,
    ClientChannelStorage,
    InMemoryClientChannelStorage,
)
from .voucher import sign_voucher

__all__ = [
    "BatchSettlementEvmScheme",
    "CHARGE_COUNTS_METADATA_KEY",
    "ChargeCountsMetadata",
    "ChannelSalt",
    "ClaimAttestation",
    "ClaimAttestationRow",
    "charge_counts_metadata",
    "decode_claim_attestation",
    "normalize_channel_salt",
    "parse_charge_counts_metadata",
    "BatchSettlementClientContext",
    "BatchSettlementClientDeps",
    "ChannelSettleLocal",
    "BatchSettlementDepositPolicy",
    "BatchSettlementDepositStrategy",
    "BatchSettlementDepositStrategyContext",
    "BatchSettlementEvmSchemeOptions",
    "ResolvedClientOptions",
    "ClientChannelStorage",
    "InMemoryClientChannelStorage",
    "FileClientChannelStorage",
    "FileChannelStorageOptions",
    "RefundOptions",
    "build_channel_config",
    "compute_channel_id",
    "create_batch_settlement_client_hooks",
    "create_batch_settlement_eip3009_deposit_payload",
    "create_batch_settlement_permit2_deposit_payload",
    "deposit_amount_for_request",
    "apply_max_deposit",
    "max_deposit_from_spend_cap",
    "parse_announced_min_deposit",
    "get_channel",
    "has_channel",
    "is_batch_settlement_evm_scheme_options",
    "process_corrective_payment_required",
    "process_payment_response",
    "read_channel_balance_and_total_claimed",
    "recover_channel",
    "recover_from_onchain_state",
    "recover_from_signature",
    "refund_channel",
    "resolve_client_options",
    "sign_voucher",
    "update_channel_after_refund",
    "update_channel_from_settle",
    "validate_deposit_policy",
]
