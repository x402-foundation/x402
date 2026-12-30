"""Unit tests for delegated caller auth in `BatchSettlementEvmFacilitator`.

Chain access is replaced at the verify/execute seams so the tests exercise only the caller
gate: which requests are rejected, which are let through, and how bindings are written and
reverted around a deposit.
"""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_CHANNEL_ID_MISMATCH,
        ERR_CLAIM_PAYLOAD,
        ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
        ERR_REFUND_AUTHORIZER_SIGNATURE,
        ERR_TRANSACTION_REVERTED,
        ERR_VOUCHER_STORE_UNAVAILABLE,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator import claim as claim_mod
    from x402.mechanisms.evm.batch_settlement.facilitator import deposit as deposit_mod
    from x402.mechanisms.evm.batch_settlement.facilitator import refund as refund_mod
    from x402.mechanisms.evm.batch_settlement.facilitator import voucher as voucher_mod
    from x402.mechanisms.evm.batch_settlement.facilitator.delegated_auth import (
        DelegatedSettleContext,
        DelegatedSettleStep,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.deposit import (
        _deposit_settlement_cache_key,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.scheme import (
        BatchSettlementEvmFacilitator,
        BatchSettlementEvmFacilitatorConfig,
    )
    from x402.mechanisms.evm.batch_settlement.storage import (
        DelegatedAuthBinding,
        InMemoryDelegatedAuthStore,
    )
    from x402.mechanisms.evm.batch_settlement.types import (
        ChannelConfig,
        ClaimPayload,
        DepositAuthorization,
        DepositFields,
        DepositPayload,
        EnrichedRefundPayload,
        Erc3009Authorization,
        VoucherClaim,
        VoucherFields,
    )
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.mechanisms.evm.constants import ERR_SETTLEMENT_PENDING, TX_STATUS_SUCCESS
    from x402.pending_settlement_store import InMemoryPendingSettlementStore
    from x402.schemas import PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse

    from ..receipt_logs import deposited_log
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"
PAYER = "0x1111111111111111111111111111111111111111"
RECEIVER = "0x3333333333333333333333333333333333333333"
FACILITATOR_AUTHORIZER = "0x4444444444444444444444444444444444444444"
SELF_AUTHORIZER = "0x2222222222222222222222222222222222222222"
TOKEN = "0x5555555555555555555555555555555555555555"
TX_HASH = "0x" + "cd" * 32
SIGNATURE = "0x" + "33" * 65


class _AuthorizerSigner:
    address = FACILITATOR_AUTHORIZER

    def sign_typed_data(self, **kwargs) -> str:  # pragma: no cover - never reached
        return "0x" + "11" * 65


def _config(receiver_authorizer: str = FACILITATOR_AUTHORIZER, salt: int = 1) -> ChannelConfig:
    return ChannelConfig(
        payer=PAYER,
        payer_authorizer=PAYER,
        receiver=RECEIVER,
        receiver_authorizer=receiver_authorizer,
        token=TOKEN,
        withdraw_delay=900,
        salt="0x" + f"{salt:064x}",
    )


def _channel_id(config: ChannelConfig) -> str:
    return compute_channel_id(config, NETWORK)


def _requirements() -> PaymentRequirements:
    return PaymentRequirements(
        scheme="batch-settlement",
        network=NETWORK,
        asset=TOKEN,
        amount="500",
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra={"receiverAuthorizer": FACILITATOR_AUTHORIZER},
    )


def _envelope(raw: dict) -> PaymentPayload:
    return PaymentPayload(x402_version=2, payload=raw, accepted=_requirements())


def _voucher(config: ChannelConfig) -> VoucherFields:
    return VoucherFields(
        channel_id=_channel_id(config), max_claimable_amount="1000", signature="0x" + "11" * 65
    )


def _voucher_body(config: ChannelConfig, type_: str = "voucher") -> dict:
    return {
        "type": type_,
        "channelConfig": config.to_dict(),
        "voucher": _voucher(config).to_dict(),
    }


def _deposit_payload(config: ChannelConfig) -> DepositPayload:
    payload = DepositPayload()
    payload.channel_config = config
    payload.voucher = _voucher(config)
    payload.deposit = DepositFields(
        amount="500",
        authorization=DepositAuthorization(
            erc3009_authorization=Erc3009Authorization(
                valid_after="0",
                valid_before="99999999999",
                salt="0x" + "22" * 32,
                signature=SIGNATURE,
            )
        ),
    )
    return payload


def _claim(config: ChannelConfig) -> VoucherClaim:
    return VoucherClaim(
        channel=config, max_claimable_amount="1000", signature="0xdead", total_claimed="0"
    )


def _claim_body(*configs: ChannelConfig, claim_signature: str | None = None) -> dict:
    payload = ClaimPayload(
        claims=[_claim(config) for config in configs], claim_authorizer_signature=claim_signature
    )
    return payload.to_dict()


def _refund_body(
    config: ChannelConfig,
    *,
    refund_signature: str | None,
    claims: list[ChannelConfig] | None = None,
    claim_signature: str | None = None,
) -> dict:
    refund = EnrichedRefundPayload()
    refund.channel_config = config
    refund.voucher = _voucher(config)
    refund.amount = "500"
    refund.refund_nonce = "0"
    refund.claims = [_claim(c) for c in claims or []]
    refund.refund_authorizer_signature = refund_signature
    refund.claim_authorizer_signature = claim_signature
    return refund.to_dict()


class _Resolver:
    """Resolver stub that records every context it is asked to authenticate."""

    def __init__(self, identity: str = "project-a") -> None:
        self.identity = identity
        self.error: Exception | None = None
        self.contexts: list[DelegatedSettleContext] = []

    def __call__(self, dctx: DelegatedSettleContext) -> str:
        self.contexts.append(dctx)
        if self.error is not None:
            raise self.error
        return self.identity

    @property
    def steps(self) -> list[DelegatedSettleStep]:
        return [dctx.step for dctx in self.contexts]


class _FailingGetStore(InMemoryDelegatedAuthStore):
    def get(self, channel_id: str, network: str):
        raise RuntimeError("store down")


class _GetOnlyStore:
    """Store that does not implement the optional batch getter."""

    def __init__(self, inner: InMemoryDelegatedAuthStore) -> None:
        self.inner = inner
        self.get_calls = 0

    def bind(self, binding: DelegatedAuthBinding) -> bool:
        return self.inner.bind(binding)

    def get(self, channel_id: str, network: str):
        self.get_calls += 1
        return self.inner.get(channel_id, network)

    def revert_bind(self, channel_id: str, network: str, open_token: str) -> None:
        self.inner.revert_bind(channel_id, network, open_token)


def _bind(store, config: ChannelConfig, identity: str, token: str = "") -> None:
    store.bind(
        DelegatedAuthBinding(
            channel_id=_channel_id(config),
            network=NETWORK,
            caller_identity=identity,
            receiver=RECEIVER,
            open_token=token,
        )
    )


def _facilitator(
    resolver: _Resolver | None,
    store,
    *,
    signer=None,
    pending_store=None,
    on_storage_error=None,
) -> BatchSettlementEvmFacilitator:
    return BatchSettlementEvmFacilitator(
        signer or _NoChainSigner(),
        _AuthorizerSigner(),  # type: ignore[arg-type]
        BatchSettlementEvmFacilitatorConfig(
            resolve_caller_identity=resolver,
            delegated_auth_store=store,
            on_storage_error=on_storage_error,
        ),
        pending_store=pending_store,
    )


class _NoChainSigner:
    def get_addresses(self) -> list[str]:  # pragma: no cover - unused
        return []


class _Receipt:
    def __init__(self, status: int = TX_STATUS_SUCCESS, logs: list | None = None) -> None:
        self.status = status
        self.logs = logs


class _DepositSigner:
    def __init__(self, receipt: _Receipt | Exception, on_write=None) -> None:
        self.write_calls = 0
        self._receipt = receipt
        self._on_write = on_write

    def write_contract(self, *args, **kwargs) -> str:
        self.write_calls += 1
        if self._on_write is not None:
            self._on_write()
        return TX_HASH

    def wait_for_transaction_receipt(self, tx_hash: str) -> _Receipt:
        if isinstance(self._receipt, Exception):
            raise self._receipt
        return self._receipt


@pytest.fixture
def executed(monkeypatch) -> list[str]:
    """Replace claim and refund submission, recording which ones were reached."""
    calls: list[str] = []

    def _record(name: str):
        def _execute(*args, **kwargs) -> SettleResponse:
            calls.append(name)
            return SettleResponse(success=True, transaction=TX_HASH, network=NETWORK)

        return _execute

    monkeypatch.setattr(claim_mod, "execute_claim_with_signature", _record("claim"))
    monkeypatch.setattr(refund_mod, "execute_refund_with_signature", _record("refund"))
    return calls


@pytest.fixture
def inner_verify(monkeypatch) -> list[str]:
    """Replace the chain-backed verifiers, recording which ones were reached."""
    calls: list[str] = []

    def _voucher_verify(*args, **kwargs) -> VerifyResponse:
        calls.append("voucher")
        return VerifyResponse(is_valid=True, payer=PAYER)

    monkeypatch.setattr(voucher_mod, "verify_voucher", _voucher_verify)
    return calls


def _patch_deposit_verify(monkeypatch, extra: dict) -> None:
    monkeypatch.setattr(
        deposit_mod,
        "verify_deposit",
        lambda *a, **k: VerifyResponse(is_valid=True, payer=PAYER, extra=extra),
    )


NEW_CHANNEL = {"balance": "0", "totalClaimed": "0", "withdrawRequestedAt": 0, "refundNonce": "0"}
OPEN_CHANNEL = {"balance": "500", "totalClaimed": "0", "withdrawRequestedAt": 0, "refundNonce": "0"}


@pytest.fixture(autouse=True)
def _direct_eip3009_deposit(monkeypatch):
    monkeypatch.setattr(deposit_mod, "_resolve_deposit_transfer_method", lambda *a, **k: "eip3009")
    monkeypatch.setattr(
        deposit_mod, "_deploy_erc3009_counterfactual_if_needed", lambda *a, **k: None
    )
    monkeypatch.setattr(
        deposit_mod,
        "_resolve_deposit_execution",
        lambda *a, **k: deposit_mod._DepositExecution(
            kind="direct",
            collector="0x9999999999999999999999999999999999999999",
            collector_data=b"",
        ),
    )


class TestConfiguration:
    def test_resolver_requires_a_store(self):
        with pytest.raises(ValueError, match="delegated_auth_store"):
            BatchSettlementEvmFacilitator(
                _NoChainSigner(),  # type: ignore[arg-type]
                _AuthorizerSigner(),  # type: ignore[arg-type]
                BatchSettlementEvmFacilitatorConfig(resolve_caller_identity=_Resolver()),
            )

    def test_resolver_advertises_delegated_refund_without_the_flag(self):
        facilitator = _facilitator(_Resolver(), InMemoryDelegatedAuthStore())

        assert facilitator.get_extra(NETWORK) == {
            "receiverAuthorizer": FACILITATOR_AUTHORIZER,
            "delegatedRefund": True,
        }

    def test_without_resolver_delegated_refund_stays_off(self):
        facilitator = BatchSettlementEvmFacilitator(
            _NoChainSigner(),  # type: ignore[arg-type]
            _AuthorizerSigner(),  # type: ignore[arg-type]
        )

        assert facilitator.get_extra(NETWORK) == {
            "receiverAuthorizer": FACILITATOR_AUTHORIZER,
            "delegatedRefund": False,
        }


class TestVoucherAndRefundVerify:
    @pytest.mark.parametrize("type_", ["voucher", "refund"])
    def test_bound_owner_is_verified_with_the_verify_step(self, type_, inner_verify):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        resolver = _Resolver("project-a")

        out = _facilitator(resolver, store).verify(
            _envelope(_voucher_body(config, type_)), _requirements()
        )

        assert out.is_valid is True
        assert inner_verify == ["voucher"]
        assert resolver.steps == [DelegatedSettleStep.VERIFY]
        assert resolver.contexts[0].channel_id == _channel_id(config)
        assert resolver.contexts[0].payer == PAYER

    @pytest.mark.parametrize("type_", ["voucher", "refund"])
    def test_other_project_is_rejected_before_inner_verify(self, type_, inner_verify):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = _facilitator(_Resolver("project-b"), store).verify(
            _envelope(_voucher_body(config, type_)), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert out.payer == PAYER
        assert inner_verify == []

    @pytest.mark.parametrize("type_", ["voucher", "refund"])
    def test_unbound_delegated_channel_is_rejected(self, type_, inner_verify):
        out = _facilitator(_Resolver("project-a"), InMemoryDelegatedAuthStore()).verify(
            _envelope(_voucher_body(_config(), type_)), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert inner_verify == []

    def test_unresolvable_identity_is_rejected(self, inner_verify):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        resolver = _Resolver()
        resolver.error = RuntimeError("no session")

        out = _facilitator(resolver, store).verify(
            _envelope(_voucher_body(config)), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert inner_verify == []

    def test_empty_identity_is_rejected(self, inner_verify):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = _facilitator(_Resolver(""), store).verify(
            _envelope(_voucher_body(config)), _requirements()
        )

        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED

    def test_store_failure_fails_closed_as_unavailable(self, inner_verify):
        out = _facilitator(_Resolver(), _FailingGetStore()).verify(
            _envelope(_voucher_body(_config())), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert inner_verify == []

    def test_self_managed_channel_skips_resolution_and_store(self, inner_verify):
        resolver = _Resolver()

        out = _facilitator(resolver, _FailingGetStore()).verify(
            _envelope(_voucher_body(_config(SELF_AUTHORIZER))), _requirements()
        )

        assert out.is_valid is True
        assert resolver.contexts == []
        assert inner_verify == ["voucher"]

    def test_channel_id_not_matching_config_is_rejected_before_resolution(self, inner_verify):
        config = _config()
        body = _voucher_body(config)
        body["voucher"]["channelId"] = _channel_id(_config(salt=2))
        resolver = _Resolver()

        out = _facilitator(resolver, InMemoryDelegatedAuthStore()).verify(
            _envelope(body), _requirements()
        )

        assert out.invalid_reason == ERR_CHANNEL_ID_MISMATCH
        assert resolver.contexts == []

    def test_without_a_resolver_nothing_is_gated(self, inner_verify):
        facilitator = BatchSettlementEvmFacilitator(
            _NoChainSigner(),  # type: ignore[arg-type]
            _AuthorizerSigner(),  # type: ignore[arg-type]
        )

        out = facilitator.verify(_envelope(_voucher_body(_config())), _requirements())

        assert out.is_valid is True


class TestDepositVerify:
    def test_brand_new_channel_is_allowed_without_a_binding(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()

        out = _facilitator(_Resolver(), InMemoryDelegatedAuthStore()).verify(
            _envelope(_deposit_payload(config).to_dict()), _requirements()
        )

        assert out.is_valid is True

    def test_top_up_by_the_bound_project_is_allowed(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = _facilitator(_Resolver("project-a"), store).verify(
            _envelope(_deposit_payload(config).to_dict()), _requirements()
        )

        assert out.is_valid is True

    def test_top_up_by_another_project_is_rejected(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = _facilitator(_Resolver("project-b"), store).verify(
            _envelope(_deposit_payload(config).to_dict()), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED

    def test_top_up_of_an_unbound_open_channel_is_rejected(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)

        out = _facilitator(_Resolver(), InMemoryDelegatedAuthStore()).verify(
            _envelope(_deposit_payload(_config()).to_dict()), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED

    def test_self_authorized_deposit_with_empty_identity_is_allowed(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)

        out = _facilitator(_Resolver(""), InMemoryDelegatedAuthStore()).verify(
            _envelope(_deposit_payload(_config(SELF_AUTHORIZER)).to_dict()), _requirements()
        )

        assert out.is_valid is True

    def test_self_authorized_deposit_conflicting_with_a_binding_is_rejected(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)
        config = _config(SELF_AUTHORIZER)
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = _facilitator(_Resolver("project-b"), store).verify(
            _envelope(_deposit_payload(config).to_dict()), _requirements()
        )

        assert out.is_valid is False
        assert out.invalid_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED


class TestDepositSettleBinding:
    def _settle(self, facilitator, config: ChannelConfig) -> SettleResponse:
        return facilitator.settle(_envelope(_deposit_payload(config).to_dict()), _requirements())

    def test_binding_exists_before_broadcast_and_survives_success(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        seen_at_broadcast: list[DelegatedAuthBinding | None] = []
        signer = _DepositSigner(
            _Receipt(logs=[deposited_log(_channel_id(config), 500, 500)]),
            on_write=lambda: seen_at_broadcast.append(store.get(_channel_id(config), NETWORK)),
        )
        resolver = _Resolver("project-a")

        out = self._settle(_facilitator(resolver, store, signer=signer), config)

        assert out.success is True
        assert seen_at_broadcast[0] is not None
        assert seen_at_broadcast[0].caller_identity == "project-a"
        assert seen_at_broadcast[0].receiver == RECEIVER
        assert store.get(_channel_id(config), NETWORK) is not None
        assert resolver.steps == [DelegatedSettleStep.DEPOSIT]

    def test_definitive_failure_reverts_the_binding_it_created(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        signer = _DepositSigner(_Receipt(status=0))

        out = self._settle(_facilitator(_Resolver(), store, signer=signer), config)

        assert out.error_reason == ERR_TRANSACTION_REVERTED
        assert store.get(_channel_id(config), NETWORK) is None

    def test_failed_verification_leaves_no_binding(self, monkeypatch):
        monkeypatch.setattr(
            deposit_mod,
            "verify_deposit",
            lambda *a, **k: VerifyResponse(is_valid=False, invalid_reason="insufficient_balance"),
        )
        config = _config()
        store = InMemoryDelegatedAuthStore()
        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver(), store, signer=signer), config)

        assert out.error_reason == "insufficient_balance"
        assert signer.write_calls == 0
        assert store.get(_channel_id(config), NETWORK) is None

    def test_pending_settlement_keeps_the_binding(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        signer = _DepositSigner(TimeoutError("rpc: timeout waiting for receipt"))

        out = self._settle(_facilitator(_Resolver(), store, signer=signer), config)

        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert store.get(_channel_id(config), NETWORK) is not None

    def test_failure_does_not_remove_a_binding_the_call_did_not_create(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a", token="earlier-deposit")
        signer = _DepositSigner(_Receipt(status=0))

        out = self._settle(_facilitator(_Resolver("project-a"), store, signer=signer), config)

        assert out.error_reason == ERR_TRANSACTION_REVERTED
        assert store.get(_channel_id(config), NETWORK) is not None

    def test_other_project_is_rejected_without_broadcast(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver("project-b"), store, signer=signer), config)

        assert out.success is False
        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert signer.write_calls == 0
        assert store.get(_channel_id(config), NETWORK).caller_identity == "project-a"  # type: ignore[union-attr]

    def test_unresolvable_identity_is_rejected_without_broadcast(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver(""), store, signer=signer), config)

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert signer.write_calls == 0
        assert store.get(_channel_id(config), NETWORK) is None

    def test_bind_failure_is_rejected_without_broadcast(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)

        class _BindFails(InMemoryDelegatedAuthStore):
            def bind(self, binding: DelegatedAuthBinding) -> bool:
                raise RuntimeError("store down")

        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver(), _BindFails(), signer=signer), _config())

        assert out.error_reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert signer.write_calls == 0

    def test_unbound_top_up_is_rejected_without_adopting_the_channel(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, OPEN_CHANNEL)
        config = _config()
        store = InMemoryDelegatedAuthStore()
        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver(), store, signer=signer), config)

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert signer.write_calls == 0
        assert store.get(_channel_id(config), NETWORK) is None

    def test_revert_failure_is_reported_and_keeps_the_deposit_result(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        errors: list[tuple[str, str]] = []

        class _RevertFails(InMemoryDelegatedAuthStore):
            def revert_bind(self, channel_id: str, network: str, open_token: str) -> None:
                raise RuntimeError("store down")

        config = _config()
        facilitator = _facilitator(
            _Resolver(),
            _RevertFails(),
            signer=_DepositSigner(_Receipt(status=0)),
            on_storage_error=lambda err, network, channel_id: errors.append((network, channel_id)),
        )

        out = self._settle(facilitator, config)

        assert out.error_reason == ERR_TRANSACTION_REVERTED
        assert errors == [(NETWORK, _channel_id(config))]

    def test_self_authorized_deposit_is_never_bound(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config(SELF_AUTHORIZER)
        store = InMemoryDelegatedAuthStore()
        resolver = _Resolver("")
        signer = _DepositSigner(_Receipt(logs=[deposited_log(_channel_id(config), 500, 500)]))

        out = self._settle(_facilitator(resolver, store, signer=signer), config)

        assert out.success is True
        assert store.get(_channel_id(config), NETWORK) is None

    def test_self_authorized_deposit_conflicting_with_a_binding_is_rejected(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config(SELF_AUTHORIZER)
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        signer = _DepositSigner(_Receipt())

        out = self._settle(_facilitator(_Resolver("project-b"), store, signer=signer), config)

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert signer.write_calls == 0


class TestDepositPendingReconcile:
    def _pending_cache_key(self, config: ChannelConfig) -> str:
        return _deposit_settlement_cache_key(_deposit_payload(config), _requirements())

    def test_wrong_caller_cannot_reconcile_and_the_pending_entry_survives(self, monkeypatch):
        config = _config()
        pending = InMemoryPendingSettlementStore()
        pending.set(self._pending_cache_key(config), TX_HASH)
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        signer = _DepositSigner(_Receipt(logs=[deposited_log(_channel_id(config), 500, 500)]))

        out = _facilitator(
            _Resolver("project-b"), store, signer=signer, pending_store=pending
        ).settle(_envelope(_deposit_payload(config).to_dict()), _requirements())

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert pending.get(self._pending_cache_key(config)) == TX_HASH
        assert store.get(_channel_id(config), NETWORK) is not None

    def test_bound_owner_reconciles_and_keeps_the_binding(self, monkeypatch):
        monkeypatch.setattr(
            deposit_mod, "read_channel_state", lambda *a, **k: (_ for _ in ()).throw(OSError())
        )
        config = _config()
        pending = InMemoryPendingSettlementStore()
        pending.set(self._pending_cache_key(config), TX_HASH)
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        signer = _DepositSigner(_Receipt(logs=[deposited_log(_channel_id(config), 500, 500)]))

        out = _facilitator(
            _Resolver("project-a"), store, signer=signer, pending_store=pending
        ).settle(_envelope(_deposit_payload(config).to_dict()), _requirements())

        assert out.success is True
        assert signer.write_calls == 0
        assert pending.get(self._pending_cache_key(config)) is None
        assert store.get(_channel_id(config), NETWORK) is not None

    def test_definitively_failed_reconcile_reverts_the_original_binding(self, monkeypatch):
        _patch_deposit_verify(monkeypatch, NEW_CHANNEL)
        config = _config()
        pending = InMemoryPendingSettlementStore()
        store = InMemoryDelegatedAuthStore()
        facilitator = _facilitator(
            _Resolver(),
            store,
            signer=_DepositSigner(TimeoutError("rpc: timeout waiting for receipt")),
            pending_store=pending,
        )
        raw = _deposit_payload(config).to_dict()
        first = facilitator.settle(_envelope(raw), _requirements())
        assert first.error_reason == ERR_SETTLEMENT_PENDING

        facilitator = _facilitator(
            _Resolver(), store, signer=_DepositSigner(_Receipt(status=0)), pending_store=pending
        )
        retry = facilitator.settle(_envelope(raw), _requirements())

        assert retry.error_reason == ERR_TRANSACTION_REVERTED
        assert store.get(_channel_id(config), NETWORK) is None

    def test_pending_entry_is_scoped_to_the_channel(self):
        other = _config(salt=2)
        first = _deposit_payload(_config())
        second = _deposit_payload(other)

        assert _deposit_settlement_cache_key(
            first, _requirements()
        ) != _deposit_settlement_cache_key(second, _requirements())


class TestClaimSettle:
    def _settle(self, facilitator, body: dict) -> SettleResponse:
        return facilitator.settle(_envelope(body), _requirements())

    def test_unsigned_claim_by_the_bound_owner_is_submitted_with_the_claim_step(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        resolver = _Resolver("project-a")

        out = self._settle(_facilitator(resolver, store), _claim_body(config))

        assert out.success is True
        assert executed == ["claim"]
        assert resolver.steps == [DelegatedSettleStep.CLAIM]
        assert resolver.contexts[0].channel_id == _channel_id(config)

    def test_unsigned_claim_by_another_project_is_rejected(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = self._settle(_facilitator(_Resolver("project-b"), store), _claim_body(config))

        assert out.success is False
        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_unsigned_claim_on_an_unbound_channel_is_rejected(self, executed):
        out = self._settle(
            _facilitator(_Resolver(), InMemoryDelegatedAuthStore()), _claim_body(_config())
        )

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_unresolvable_identity_is_rejected(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = self._settle(_facilitator(_Resolver(""), store), _claim_body(config))

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_store_failure_fails_closed_as_unavailable(self, executed):
        out = self._settle(_facilitator(_Resolver(), _FailingGetStore()), _claim_body(_config()))

        assert out.error_reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert executed == []

    def test_signed_claim_on_a_self_managed_channel_skips_resolution(self, executed):
        resolver = _Resolver()

        out = self._settle(
            _facilitator(resolver, _FailingGetStore()),
            _claim_body(_config(SELF_AUTHORIZER), claim_signature="0x" + "11" * 65),
        )

        assert out.success is True
        assert resolver.contexts == []
        assert executed == ["claim"]

    def test_signed_claim_on_a_delegated_channel_still_requires_the_owner(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = self._settle(
            _facilitator(_Resolver("project-b"), store),
            _claim_body(config, claim_signature="0x" + "11" * 65),
        )

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_batch_with_a_channel_of_another_project_is_rejected_before_submission(self, executed):
        own, foreign = _config(salt=1), _config(salt=2)
        store = InMemoryDelegatedAuthStore()
        _bind(store, own, "project-a")
        _bind(store, foreign, "project-b")

        out = self._settle(_facilitator(_Resolver("project-a"), store), _claim_body(own, foreign))

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_batch_with_an_unbound_channel_is_rejected(self, executed):
        own, unbound = _config(salt=1), _config(salt=2)
        store = InMemoryDelegatedAuthStore()
        _bind(store, own, "project-a")

        out = self._settle(_facilitator(_Resolver("project-a"), store), _claim_body(own, unbound))

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_batch_of_owned_channels_is_submitted_once(self, executed):
        first, second = _config(salt=1), _config(salt=2)
        store = InMemoryDelegatedAuthStore()
        _bind(store, first, "project-a")
        _bind(store, second, "project-a")
        resolver = _Resolver("project-a")

        out = self._settle(_facilitator(resolver, store), _claim_body(first, second))

        assert out.success is True
        assert executed == ["claim"]
        assert len(resolver.contexts) == 1

    def test_batch_falls_back_to_per_channel_lookups_without_a_batch_getter(self, executed):
        channels = [_config(salt=i) for i in range(1, 5)]
        inner = InMemoryDelegatedAuthStore()
        for channel in channels:
            _bind(inner, channel, "project-a")
        store = _GetOnlyStore(inner)

        out = self._settle(_facilitator(_Resolver("project-a"), store), _claim_body(*channels))

        assert out.success is True
        assert store.get_calls == len(channels)

    def test_batch_fallback_rejects_a_foreign_channel(self, executed):
        own, foreign = _config(salt=1), _config(salt=2)
        inner = InMemoryDelegatedAuthStore()
        _bind(inner, own, "project-a")
        _bind(inner, foreign, "project-b")

        out = self._settle(
            _facilitator(_Resolver("project-a"), _GetOnlyStore(inner)), _claim_body(own, foreign)
        )

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_batch_store_failure_fails_closed_as_unavailable(self, executed):
        class _GetManyFails(InMemoryDelegatedAuthStore):
            def get_many(self, channel_ids, network):
                raise RuntimeError("store down")

        out = self._settle(
            _facilitator(_Resolver(), _GetManyFails()),
            _claim_body(_config(salt=1), _config(salt=2)),
        )

        assert out.error_reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert executed == []

    def test_claim_with_an_uncomputable_channel_is_rejected(self, executed):
        broken = _config()
        broken.payer = "not-an-address"

        out = self._settle(
            _facilitator(_Resolver(), InMemoryDelegatedAuthStore()), _claim_body(broken)
        )

        assert out.error_reason == ERR_CLAIM_PAYLOAD
        assert executed == []


class TestRefundSettle:
    def _settle(self, facilitator, body: dict) -> SettleResponse:
        return facilitator.settle(_envelope(body), _requirements())

    def test_unsigned_refund_by_the_bound_owner_is_submitted_with_the_refund_step(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        resolver = _Resolver("project-a")

        out = self._settle(
            _facilitator(resolver, store), _refund_body(config, refund_signature=None)
        )

        assert out.success is True
        assert executed == ["refund"]
        assert resolver.steps == [DelegatedSettleStep.REFUND]
        assert resolver.contexts[0].amount == "500"

    def test_unsigned_refund_by_another_project_reports_the_missing_signature(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = self._settle(
            _facilitator(_Resolver("project-b"), store), _refund_body(config, refund_signature=None)
        )

        assert out.error_reason == ERR_REFUND_AUTHORIZER_SIGNATURE
        assert executed == []

    def test_unsigned_refund_store_failure_is_reported_as_unavailable(self, executed):
        out = self._settle(
            _facilitator(_Resolver(), _FailingGetStore()),
            _refund_body(_config(), refund_signature=None),
        )

        assert out.error_reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert executed == []

    def test_signed_refund_on_another_projects_delegated_channel_is_rejected(self, executed):
        config = _config()
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")

        out = self._settle(
            _facilitator(_Resolver("project-b"), store),
            _refund_body(config, refund_signature="0x" + "11" * 65),
        )

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_signed_refund_on_a_self_managed_channel_skips_resolution(self, executed):
        resolver = _Resolver()

        out = self._settle(
            _facilitator(resolver, _FailingGetStore()),
            _refund_body(_config(SELF_AUTHORIZER), refund_signature="0x" + "11" * 65),
        )

        assert out.success is True
        assert resolver.contexts == []
        assert executed == ["refund"]

    @pytest.mark.parametrize("claim_signature", [None, "0x" + "11" * 65])
    def test_self_managed_refund_with_foreign_delegated_claims_is_rejected(
        self, executed, claim_signature
    ):
        delegated = _config(salt=2)
        store = InMemoryDelegatedAuthStore()
        _bind(store, delegated, "project-b")

        out = self._settle(
            _facilitator(_Resolver("project-a"), store),
            _refund_body(
                _config(SELF_AUTHORIZER),
                refund_signature="0x" + "11" * 65,
                claims=[delegated],
                claim_signature=claim_signature,
            ),
        )

        assert out.error_reason == ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        assert executed == []

    def test_refund_with_owned_delegated_claims_is_submitted(self, executed):
        config = _config(salt=1)
        store = InMemoryDelegatedAuthStore()
        _bind(store, config, "project-a")
        resolver = _Resolver("project-a")

        out = self._settle(
            _facilitator(resolver, store),
            _refund_body(config, refund_signature=None, claims=[config]),
        )

        assert out.success is True
        assert resolver.steps == [DelegatedSettleStep.REFUND, DelegatedSettleStep.CLAIM]
        assert executed == ["refund"]

    def test_refund_whose_channel_id_does_not_match_its_config_is_rejected(self, executed):
        config = _config()
        body = _refund_body(config, refund_signature=None)
        body["voucher"]["channelId"] = _channel_id(_config(salt=2))
        resolver = _Resolver()

        out = self._settle(_facilitator(resolver, InMemoryDelegatedAuthStore()), body)

        assert out.error_reason == ERR_CHANNEL_ID_MISMATCH
        assert resolver.contexts == []
        assert executed == []
