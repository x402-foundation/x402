"""Facilitator-side dispatcher for the batch-settlement EVM scheme."""

from __future__ import annotations

from dataclasses import dataclass, field

from .....interfaces import FacilitatorContext
from .....pending_settlement_store import InMemoryPendingSettlementStore, PendingSettlementStore
from .....schemas import (
    PaymentPayload,
    PaymentRequirements,
    SettleResponse,
    VerifyResponse,
)
from ...data_suffix import resolve_data_suffix
from ...signer import FacilitatorEvmSigner
from ..constants import SCHEME_BATCH_SETTLEMENT
from ..errors import (
    ERR_INVALID_PAYLOAD_TYPE,
    ERR_INVALID_SCHEME,
    ERR_NETWORK_MISMATCH,
)
from ..types import (
    AuthorizerSigner,
    ChannelConfig,
    ClaimPayload,
    DepositPayload,
    EnrichedRefundPayload,
    SettlePayload,
    is_claim_payload,
    is_deposit_payload,
    is_enriched_refund_payload,
    is_refund_payload,
    is_settle_payload,
    is_voucher_payload,
)


@dataclass
class BatchSettlementEvmFacilitatorConfig:
    """Optional configuration for :class:`BatchSettlementEvmFacilitator`.

    Attributes:
        eip6492_allowed_factories: Allowlist of factory contract addresses (hex strings,
            case-insensitive) the facilitator will call to deploy an undeployed (ERC-6492
            counterfactual) smart wallet before an ERC-3009 deposit.  An empty list
            (the default) denies all factory deployment.
        delegated_refund: When True, the facilitator signs a refund that carries no
            ``refundAuthorizerSignature`` with ``authorizer_signer``. Only enable it when
            ``/settle`` callers are authenticated out of band: ``/settle`` does not
            authenticate who asked for the refund. Requires ``authorizer_signer``.
            Advertised as ``delegatedRefund`` in ``/supported``. Defaults to False.
    """

    eip6492_allowed_factories: list[str] = field(default_factory=list)
    delegated_refund: bool = False


class BatchSettlementEvmFacilitator:
    """SchemeNetworkFacilitator implementation for batch-settlement on EVM."""

    scheme: str = SCHEME_BATCH_SETTLEMENT
    caip_family: str = "eip155:*"

    def __init__(
        self,
        signer: FacilitatorEvmSigner,
        authorizer_signer: AuthorizerSigner | None = None,
        config: BatchSettlementEvmFacilitatorConfig | None = None,
        pending_store: PendingSettlementStore | None = None,
    ) -> None:
        """Create a facilitator scheme for verifying and settling batch-settlement payments.

        Args:
            signer: Facilitator EVM signer(s) used for tx submission and onchain reads.
            authorizer_signer: Optional dedicated key that signs missing
                `claimWithSignature` authorizations. When provided, the facilitator
                advertises its address as `receiverAuthorizer` in `/supported` and
                signs a missing claim signature with this key. A refund without
                `refundAuthorizerSignature` is rejected unless `config.delegated_refund`
                is set. Omit it so no `receiverAuthorizer` is advertised and servers
                supply their own claim signatures.
            config: Optional configuration (e.g. ERC-6492 factory allowlist).
            pending_store: Optional store letting a retried deposit or refund settle
                reconcile against an already-broadcast transaction instead of re-verifying
                and re-broadcasting (see settlement_pending). Claim and settle are
                idempotent onchain and do not consult it. Defaults to a fresh in-memory
                store when omitted.
        """
        cfg = config or BatchSettlementEvmFacilitatorConfig()
        if cfg.delegated_refund and authorizer_signer is None:
            raise ValueError("delegated_refund requires an authorizer_signer")
        self._signer = signer
        self._authorizer_signer = authorizer_signer
        self._delegated_refund = cfg.delegated_refund
        self._eip6492_allowed_factories = list(cfg.eip6492_allowed_factories)
        self._pending_store: PendingSettlementStore = (
            pending_store or InMemoryPendingSettlementStore()
        )

    def get_extra(self, network: str) -> dict | None:
        if self._authorizer_signer is None:
            return None
        return {
            "receiverAuthorizer": self._authorizer_signer.address,
            "delegatedRefund": self._delegated_refund,
        }

    def get_signers(self, network: str) -> list[str]:
        return list(self._signer.get_addresses())

    def verify(
        self,
        payload: PaymentPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None = None,
    ) -> VerifyResponse:
        raw = payload.payload

        if (
            payload.accepted.scheme != SCHEME_BATCH_SETTLEMENT
            or requirements.scheme != SCHEME_BATCH_SETTLEMENT
        ):
            return VerifyResponse(is_valid=False, invalid_reason=ERR_INVALID_SCHEME)

        if payload.accepted.network != requirements.network:
            return VerifyResponse(is_valid=False, invalid_reason=ERR_NETWORK_MISMATCH)

        if is_deposit_payload(raw):
            from .deposit import verify_deposit

            deposit = DepositPayload.from_dict(raw)
            return verify_deposit(
                self._signer,
                payload,
                deposit,
                requirements,
                context,
                self._eip6492_allowed_factories,
            )

        if is_voucher_payload(raw):
            from .voucher import verify_voucher

            channel_config = ChannelConfig.from_dict(raw["channelConfig"])
            return verify_voucher(self._signer, raw, requirements, channel_config)

        if is_refund_payload(raw):
            from .voucher import verify_voucher

            channel_config = ChannelConfig.from_dict(raw["channelConfig"])
            return verify_voucher(self._signer, raw, requirements, channel_config)

        return VerifyResponse(is_valid=False, invalid_reason=ERR_INVALID_PAYLOAD_TYPE)

    def settle(
        self,
        payload: PaymentPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None = None,
    ) -> SettleResponse:
        raw = payload.payload
        network = str(requirements.network)

        # Resolved once and appended to whichever settlement calldata is broadcast.
        data_suffix = resolve_data_suffix(context, payload, requirements)

        if is_deposit_payload(raw):
            from .deposit import settle_deposit

            deposit = DepositPayload.from_dict(raw)
            return settle_deposit(
                self._signer,
                payload,
                deposit,
                requirements,
                context,
                self._eip6492_allowed_factories,
                data_suffix=data_suffix,
                pending_store=self._pending_store,
            )

        if is_claim_payload(raw):
            from .claim import execute_claim_with_signature

            claim = ClaimPayload.from_dict(raw)
            return execute_claim_with_signature(
                self._signer,
                claim,
                requirements,
                self._authorizer_signer,
                data_suffix=data_suffix,
            )

        if is_enriched_refund_payload(raw):
            from .refund import execute_refund_with_signature

            refund = EnrichedRefundPayload.from_dict(raw)
            return execute_refund_with_signature(
                self._signer,
                refund,
                requirements,
                self._authorizer_signer,
                data_suffix=data_suffix,
                delegated_refund=self._delegated_refund,
                pending_store=self._pending_store,
            )

        if is_settle_payload(raw):
            from .settle import execute_settle

            settle = SettlePayload.from_dict(raw)
            return execute_settle(self._signer, settle, requirements, data_suffix=data_suffix)

        return SettleResponse(
            success=False,
            error_reason=ERR_INVALID_PAYLOAD_TYPE,
            transaction="",
            network=network,
        )


__all__ = ["BatchSettlementEvmFacilitator"]
