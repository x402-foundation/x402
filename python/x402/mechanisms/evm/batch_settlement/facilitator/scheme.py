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
    ERR_CLAIM_PAYLOAD,
    ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
    ERR_INVALID_PAYLOAD_TYPE,
    ERR_INVALID_SCHEME,
    ERR_NETWORK_MISMATCH,
    ERR_REFUND_AUTHORIZER_SIGNATURE,
    ERR_VOUCHER_STORE_UNAVAILABLE,
)
from ..storage.delegated_auth import DelegatedAuthStore
from ..types import (
    AuthorizerSigner,
    ChannelConfig,
    ClaimPayload,
    DepositPayload,
    EnrichedRefundPayload,
    SettlePayload,
    VoucherClaim,
    is_claim_payload,
    is_deposit_payload,
    is_enriched_refund_payload,
    is_refund_payload,
    is_settle_payload,
    is_voucher_payload,
)
from ..utils import channel_id_binding_error, compute_channel_id
from .delegated_auth import (
    DelegatedDepositBinding,
    DelegatedSettleContext,
    DelegatedSettleStep,
    OnDelegatedAuthStorageError,
    ResolveCallerIdentity,
    check_delegated_channel_bindings,
    check_delegated_channel_caller,
    check_delegated_channel_caller_with_status,
    failed_settle_response,
    resolve_delegated_caller,
    resolve_deposit_delegated_binding,
    uses_delegated_authorizer,
)
from .deposit import is_verify_extra_channel_open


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
            authenticate who asked for the refund unless ``resolve_caller_identity`` and
            ``delegated_auth_store`` are also configured. Requires ``authorizer_signer``.
            Advertised as ``delegatedRefund`` in ``/supported``. Defaults to False.
        resolve_caller_identity: Resolves a stable caller identity for delegated verify and
            settle requests. With an ``authorizer_signer``, ``/supported`` advertises
            ``delegatedRefund: true``. A raised error or an empty identity rejects the request
            as unauthenticated. Requires ``delegated_auth_store``.
        delegated_auth_store: Store of ``(channel_id, network) -> caller identity`` bindings
            written on deposit and enforced on delegated verify, voucher, refund, top-up
            deposit, and claim steps. The in-memory default is per process; share a durable
            implementation across replicas.
        on_storage_error: Called with ``(error, network, channel_id)`` when the store fails to
            remove the binding of a deposit that definitively failed. The deposit error is still
            returned to the caller. Defaults to logging it.
    """

    eip6492_allowed_factories: list[str] = field(default_factory=list)
    delegated_refund: bool = False
    resolve_caller_identity: ResolveCallerIdentity | None = None
    delegated_auth_store: DelegatedAuthStore | None = None
    on_storage_error: OnDelegatedAuthStorageError | None = None


@dataclass(frozen=True)
class _DelegatedAuth:
    resolve_caller_identity: ResolveCallerIdentity
    store: DelegatedAuthStore
    on_storage_error: OnDelegatedAuthStorageError | None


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
            config: Optional configuration (e.g. ERC-6492 factory allowlist and delegated caller
                auth via `resolve_caller_identity` + `delegated_auth_store`).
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
        self._delegated_auth: _DelegatedAuth | None = None
        if cfg.resolve_caller_identity is not None:
            if cfg.delegated_auth_store is None:
                raise ValueError("resolve_caller_identity requires delegated_auth_store")
            self._delegated_auth = _DelegatedAuth(
                cfg.resolve_caller_identity, cfg.delegated_auth_store, cfg.on_storage_error
            )
        self._delegated_refund = authorizer_signer is not None and (
            cfg.delegated_refund or self._delegated_auth is not None
        )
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
            assert deposit.channel_config is not None and deposit.voucher is not None
            assert deposit.deposit is not None
            has_binding, auth_err = self._check_self_managed_verify_caller(
                payload,
                deposit.channel_config,
                deposit.voucher.channel_id,
                deposit.deposit.amount,
                requirements,
                context,
                False,
            )
            if auth_err:
                return VerifyResponse(
                    is_valid=False, invalid_reason=auth_err, payer=deposit.channel_config.payer
                )
            verified = verify_deposit(
                self._signer,
                payload,
                deposit,
                requirements,
                context,
                self._eip6492_allowed_factories,
            )
            if (
                verified.is_valid
                and self._delegated_auth is not None
                and not has_binding
                and uses_delegated_authorizer(self._authorizer_signer, deposit.channel_config)
                and is_verify_extra_channel_open(verified.extra)
            ):
                return VerifyResponse(
                    is_valid=False,
                    invalid_reason=ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
                    payer=deposit.channel_config.payer,
                )
            return verified

        if is_voucher_payload(raw):
            from .voucher import verify_voucher

            channel_config = ChannelConfig.from_dict(raw["channelConfig"])
            _, auth_err = self._check_self_managed_verify_caller(
                payload,
                channel_config,
                raw["voucher"]["channelId"],
                requirements.amount,
                requirements,
                context,
                True,
            )
            if auth_err:
                return VerifyResponse(
                    is_valid=False, invalid_reason=auth_err, payer=channel_config.payer
                )
            return verify_voucher(self._signer, raw, requirements, channel_config)

        if is_refund_payload(raw):
            from .voucher import verify_voucher

            channel_config = ChannelConfig.from_dict(raw["channelConfig"])
            _, auth_err = self._check_self_managed_verify_caller(
                payload,
                channel_config,
                raw["voucher"]["channelId"],
                "",
                requirements,
                context,
                True,
            )
            if auth_err:
                return VerifyResponse(
                    is_valid=False, invalid_reason=auth_err, payer=channel_config.payer
                )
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
            delegated_binding = self._check_deposit_delegated_caller(
                payload, deposit, requirements, context
            )
            if isinstance(delegated_binding, SettleResponse):
                return delegated_binding
            return settle_deposit(
                self._signer,
                payload,
                deposit,
                requirements,
                context,
                self._eip6492_allowed_factories,
                data_suffix=data_suffix,
                pending_store=self._pending_store,
                delegated=delegated_binding,
            )

        if is_claim_payload(raw):
            from .claim import execute_claim_with_signature

            claim = ClaimPayload.from_dict(raw)
            auth_err = self._check_claim_delegated_caller(
                payload, claim.claims, claim.claim_authorizer_signature, requirements, context
            )
            if auth_err:
                return SettleResponse(
                    success=False, error_reason=auth_err, transaction="", network=network
                )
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
            auth_err = self._check_self_managed_refund_caller(
                payload, refund, requirements, context
            ) or self._check_claim_delegated_caller(
                payload, refund.claims, refund.claim_authorizer_signature, requirements, context
            )
            if auth_err:
                return SettleResponse(
                    success=False, error_reason=auth_err, transaction="", network=network
                )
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

    def _check_self_managed_verify_caller(
        self,
        payload: PaymentPayload,
        channel_config: ChannelConfig,
        channel_id: str,
        amount: str,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None,
        require_existing: bool,
    ) -> tuple[bool, str | None]:
        """Enforce delegated caller ownership during verify.

        A voucher or refund step requires an existing binding on a delegated channel. A deposit
        step only requires that an existing binding, if any, belongs to the caller.

        Returns:
            ``(has_binding, error_reason)``.
        """
        if self._delegated_auth is None:
            return False, None
        is_delegated = uses_delegated_authorizer(self._authorizer_signer, channel_config)
        if require_existing and not is_delegated:
            return False, None
        bind_err = channel_id_binding_error(channel_config, channel_id, requirements.network)
        if bind_err:
            return False, bind_err
        return check_delegated_channel_caller_with_status(
            self._delegated_auth.resolve_caller_identity,
            self._delegated_auth.store,
            DelegatedSettleContext(
                step=DelegatedSettleStep.VERIFY,
                channel_id=channel_id,
                network=str(requirements.network),
                payer=channel_config.payer,
                amount=amount,
                payload=payload,
                requirements=requirements,
                facilitator_context=context,
            ),
            is_delegated,
            require_existing,
        )

    def _check_deposit_delegated_caller(
        self,
        payload: PaymentPayload,
        deposit: DepositPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None,
    ) -> DelegatedDepositBinding | SettleResponse | None:
        """Authenticate a deposit settle caller.

        Returns:
            The binding to write before broadcasting when the channel delegates its
            ``receiverAuthorizer`` to this facilitator, a failed response when the caller is
            rejected, or ``None`` when no binding is needed.
        """
        if self._delegated_auth is None:
            return None
        assert deposit.channel_config is not None and deposit.voucher is not None
        assert deposit.deposit is not None
        if uses_delegated_authorizer(self._authorizer_signer, deposit.channel_config):
            return resolve_deposit_delegated_binding(
                self._delegated_auth.resolve_caller_identity,
                self._delegated_auth.store,
                self._delegated_auth.on_storage_error,
                payload,
                deposit,
                requirements,
                context,
            )
        network = str(requirements.network)
        payer = deposit.channel_config.payer
        bind_err = channel_id_binding_error(
            deposit.channel_config, deposit.voucher.channel_id, requirements.network
        )
        if bind_err:
            return failed_settle_response(
                bind_err, "channelId does not match channelConfig", network, payer
            )
        auth_err = check_delegated_channel_caller(
            self._delegated_auth.resolve_caller_identity,
            self._delegated_auth.store,
            DelegatedSettleContext(
                step=DelegatedSettleStep.DEPOSIT,
                channel_id=deposit.voucher.channel_id,
                network=network,
                payer=payer,
                amount=deposit.deposit.amount,
                payload=payload,
                requirements=requirements,
                facilitator_context=context,
            ),
            False,
            False,
        )
        if auth_err:
            return failed_settle_response(
                auth_err, "delegated deposit settle is unauthenticated", network, payer
            )
        return None

    def _check_claim_delegated_caller(
        self,
        payload: PaymentPayload,
        claims: list[VoucherClaim],
        claim_authorizer_signature: str | None,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None,
    ) -> str | None:
        """Enforce delegated caller ownership for every delegated or unsigned claim in a batch.

        Claims that carry a ``claim_authorizer_signature`` on a channel that does not delegate
        to this facilitator are skipped.
        """
        if self._delegated_auth is None:
            return None
        checked: list[tuple[VoucherClaim, str]] = []
        for claim in claims:
            if claim_authorizer_signature and not uses_delegated_authorizer(
                self._authorizer_signer, claim.channel
            ):
                continue
            try:
                channel_id = compute_channel_id(claim.channel, requirements.network)
            except Exception:
                return ERR_CLAIM_PAYLOAD
            checked.append((claim, channel_id))
        if not checked:
            return None

        first_claim, first_channel_id = checked[0]
        identity, error_reason = resolve_delegated_caller(
            self._delegated_auth.resolve_caller_identity,
            DelegatedSettleContext(
                step=DelegatedSettleStep.CLAIM,
                channel_id=first_channel_id,
                network=str(requirements.network),
                payer=first_claim.channel.payer,
                amount=first_claim.total_claimed,
                payload=payload,
                requirements=requirements,
                facilitator_context=context,
            ),
            True,
        )
        if error_reason:
            return error_reason
        unique_channel_ids = list(
            {channel_id.lower(): channel_id for _, channel_id in checked}.values()
        )
        return check_delegated_channel_bindings(
            self._delegated_auth.store, unique_channel_ids, str(requirements.network), identity
        )

    def _check_self_managed_refund_caller(
        self,
        payload: PaymentPayload,
        refund: EnrichedRefundPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None,
    ) -> str | None:
        """Enforce delegated caller ownership for a refund settle.

        A signed refund on a channel that does not delegate to this facilitator needs no
        binding. Every other refund must come from the bound caller; an unsigned refund from
        anyone else is reported as a missing refund signature.
        """
        if self._delegated_auth is None:
            return None
        assert refund.channel_config is not None and refund.voucher is not None
        has_refund_signature = bool(refund.refund_authorizer_signature)
        if has_refund_signature and not uses_delegated_authorizer(
            self._authorizer_signer, refund.channel_config
        ):
            return None
        bind_err = channel_id_binding_error(
            refund.channel_config, refund.voucher.channel_id, requirements.network
        )
        if bind_err:
            return bind_err
        caller_err = check_delegated_channel_caller(
            self._delegated_auth.resolve_caller_identity,
            self._delegated_auth.store,
            DelegatedSettleContext(
                step=DelegatedSettleStep.REFUND,
                channel_id=refund.voucher.channel_id,
                network=str(requirements.network),
                payer=refund.channel_config.payer,
                amount=refund.amount,
                payload=payload,
                requirements=requirements,
                facilitator_context=context,
            ),
            True,
            True,
        )
        if not caller_err:
            return None
        if has_refund_signature or caller_err == ERR_VOUCHER_STORE_UNAVAILABLE:
            return caller_err
        return ERR_REFUND_AUTHORIZER_SIGNATURE


__all__ = ["BatchSettlementEvmFacilitator"]
