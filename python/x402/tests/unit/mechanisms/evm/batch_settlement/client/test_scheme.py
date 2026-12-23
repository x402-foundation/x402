"""Unit tests for the client-side `BatchSettlementEvmScheme`."""

from __future__ import annotations

import pytest

try:
    from eth_account import Account

    from x402.interfaces import PaymentPayloadContext
    from x402.mechanisms.evm.batch_settlement.client.channel import (
        BatchSettlementClientDeps,
        build_channel_config,
    )
    from x402.mechanisms.evm.batch_settlement.client.config import (
        BatchSettlementDepositPolicy,
        BatchSettlementEvmSchemeOptions,
    )
    from x402.mechanisms.evm.batch_settlement.client.scheme import (
        BatchSettlementEvmScheme,
    )
    from x402.mechanisms.evm.batch_settlement.client.storage import (
        BatchSettlementClientContext,
        InMemoryClientChannelStorage,
    )
    from x402.mechanisms.evm.batch_settlement.constants import (
        SCHEME_BATCH_SETTLEMENT,
    )
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig, is_voucher_payload
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.mechanisms.evm.signer import _reset_sponsoring_warnings
    from x402.mechanisms.evm.signers import EthAccountSigner
    from x402.schemas import (
        PaymentPayload,
        PaymentRequirements,
        PaymentResponseContext,
        SettleResponse,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:84532"
TOKEN = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
RECEIVER = "0x3333333333333333333333333333333333333333"
RECEIVER_AUTHORIZER = "0x4444444444444444444444444444444444444444"
TEST_PRIVATE_KEY = "0xa915e4eaadfaa5e6f59574d2c8e1d2a4cd2b6c0c0b9f6a3c7d9e2b8f5a4e3c2d"
SPEND_CAP = PaymentPayloadContext(max_amount_per_payment="1000000")


def _signer() -> EthAccountSigner:
    return EthAccountSigner(Account.from_key(TEST_PRIVATE_KEY))


def _requirements(
    amount: str = "100",
    extra: dict | None = None,
) -> PaymentRequirements:
    return PaymentRequirements(
        scheme=SCHEME_BATCH_SETTLEMENT,
        network=NETWORK,
        asset=TOKEN,
        amount=amount,
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra=extra
        if extra is not None
        else {
            "receiverAuthorizer": RECEIVER_AUTHORIZER,
            "name": "USDC",
            "version": "2",
        },
    )


def _channel_id_for(signer: EthAccountSigner, salt: str = "0x" + "00" * 32) -> str:
    config = ChannelConfig(
        payer=signer.address,
        payer_authorizer=signer.address,
        receiver=RECEIVER,
        receiver_authorizer=RECEIVER_AUTHORIZER,
        token=TOKEN,
        withdraw_delay=900,
        salt=salt,
    )
    return compute_channel_id(config, NETWORK).lower()


class TestConstruction:
    def test_basic_construction(self):
        s = BatchSettlementEvmScheme(_signer())
        assert s.scheme == SCHEME_BATCH_SETTLEMENT

    def test_payer_authorizer_must_match_voucher_signer(self):
        signer = _signer()
        # voucher_signer differs from payer_authorizer → must raise.
        other_voucher_signer = EthAccountSigner(Account.from_key("0x" + "11" * 32))
        opts = BatchSettlementEvmSchemeOptions(
            payer_authorizer="0x9999999999999999999999999999999999999999",
            voucher_signer=other_voucher_signer,
        )
        with pytest.raises(ValueError, match="payer_authorizer"):
            BatchSettlementEvmScheme(signer, opts)


class TestCreatePaymentPayload:
    def test_first_request_creates_deposit_payload(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer)
        out = s.create_payment_payload(_requirements(amount="100"))
        assert out["type"] == "deposit"
        assert "channelConfig" in out
        assert "voucher" in out
        assert "deposit" in out

    def test_existing_channel_with_balance_emits_voucher(self):
        signer = _signer()
        storage = InMemoryClientChannelStorage()
        cid = _channel_id_for(signer)
        storage.set(
            cid,
            BatchSettlementClientContext(
                balance="10000",
                charged_cumulative_amount="0",
            ),
        )
        s = BatchSettlementEvmScheme(
            signer,
            BatchSettlementEvmSchemeOptions(storage=storage),
        )
        out = s.create_payment_payload(_requirements(amount="100"))
        assert out["type"] == "voucher"
        assert out["voucher"]["maxClaimableAmount"] == "100"

    def test_top_up_when_max_claimable_exceeds_balance(self):
        signer = _signer()
        storage = InMemoryClientChannelStorage()
        cid = _channel_id_for(signer)
        storage.set(
            cid,
            BatchSettlementClientContext(
                balance="50",
                charged_cumulative_amount="0",
            ),
        )
        s = BatchSettlementEvmScheme(
            signer,
            BatchSettlementEvmSchemeOptions(storage=storage),
        )
        out = s.create_payment_payload(_requirements(amount="100"))
        assert out["type"] == "deposit"

    def test_deposit_strategy_can_skip(self):
        """When deposit_strategy returns False on top-up scenario, fall back to voucher-only."""
        signer = _signer()
        storage = InMemoryClientChannelStorage()
        cid = _channel_id_for(signer)
        storage.set(
            cid,
            BatchSettlementClientContext(
                balance="10000",  # enough balance, no top-up needed → voucher anyway
            ),
        )
        # Strategy returning False would only matter if a deposit was needed.
        s = BatchSettlementEvmScheme(
            signer,
            BatchSettlementEvmSchemeOptions(
                storage=storage,
                deposit_strategy=lambda ctx: False,
            ),
        )
        out = s.create_payment_payload(_requirements(amount="100"))
        assert out["type"] == "voucher"

    def test_unsupported_asset_transfer_method_raises(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer)
        req = _requirements(
            amount="100",
            extra={
                "receiverAuthorizer": RECEIVER_AUTHORIZER,
                "assetTransferMethod": "bogus",
                "name": "USDC",
                "version": "2",
            },
        )
        with pytest.raises(ValueError, match="assetTransferMethod"):
            s.create_payment_payload(req)

    def test_uses_deposit_multiplier_when_depositing(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=7))
        result = s.create_payment_payload(_requirements(amount="1000"), context=SPEND_CAP)
        assert result["deposit"]["amount"] == "7000"

    def test_honors_valid_extra_min_deposit_over_deposit_multiplier(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=7))
        result = s.create_payment_payload(
            _requirements(
                amount="1000",
                extra={
                    "name": "USDC",
                    "version": "2",
                    "receiverAuthorizer": RECEIVER_AUTHORIZER,
                    "withdrawDelay": 900,
                    "minDeposit": "15000",
                },
            ),
            context=SPEND_CAP,
        )
        assert result["deposit"]["amount"] == "15000"

    def test_falls_back_to_deposit_multiplier_when_extra_min_deposit_is_below_amount(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=5))
        result = s.create_payment_payload(
            _requirements(
                amount="1000",
                extra={
                    "name": "USDC",
                    "version": "2",
                    "receiverAuthorizer": RECEIVER_AUTHORIZER,
                    "withdrawDelay": 900,
                    "minDeposit": "500",
                },
            ),
            context=SPEND_CAP,
        )
        assert result["deposit"]["amount"] == "5000"

    def test_clamps_extra_min_deposit_to_spend_cap_times_deposit_multiplier(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=5))
        result = s.create_payment_payload(
            _requirements(
                amount="1000",
                extra={
                    "name": "USDC",
                    "version": "2",
                    "receiverAuthorizer": RECEIVER_AUTHORIZER,
                    "withdrawDelay": 900,
                    "minDeposit": "15000",
                },
            ),
            context=PaymentPayloadContext(max_amount_per_payment="800"),
        )
        assert result["deposit"]["amount"] == "4000"

    def test_rejects_a_deposit_when_the_voucher_gap_exceeds_spend_cap_times_multiplier(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer)
        with pytest.raises(ValueError, match="exceeds deposit_multiplier"):
            s.create_payment_payload(
                _requirements(amount="1000"),
                context=PaymentPayloadContext(max_amount_per_payment="100"),
            )

    def test_allows_a_deposit_when_no_spend_cap_is_configured(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer)
        result = s.create_payment_payload(_requirements(amount="1000"))
        assert result["deposit"]["amount"] == "5000"

    def test_warns_once_and_skips_sponsored_permit_when_signer_cannot_read(self, caplog):
        _reset_sponsoring_warnings()
        signer = _signer()
        scheme = BatchSettlementEvmScheme(signer)
        requirements = _requirements(
            amount="100",
            extra={
                "receiverAuthorizer": RECEIVER_AUTHORIZER,
                "name": "USDC",
                "version": "2",
                "assetTransferMethod": "permit2",
            },
        )
        advertised = {"eip2612GasSponsoring": {}}

        with caplog.at_level("WARNING", logger="x402.mechanisms.evm.signer"):
            result = scheme.create_payment_payload(requirements, advertised)

        extensions = result.get("__extensions") or {}
        assert "eip2612GasSponsoring" not in extensions
        warnings = [
            record for record in caplog.records if "cannot read the chain" in record.getMessage()
        ]
        assert len(warnings) == 1


def _make_payment_payload(payload: dict) -> PaymentPayload:
    return PaymentPayload(x402_version=2, accepted=_requirements(), payload=payload)


def _make_settle(signer_address: str, extra: dict) -> SettleResponse:
    return SettleResponse(
        success=True,
        transaction="0x",
        network=NETWORK,
        payer=signer_address,
        extra=extra,
    )


def _deps(
    signer: EthAccountSigner,
    storage: InMemoryClientChannelStorage,
) -> BatchSettlementClientDeps:
    return BatchSettlementClientDeps(
        signer=signer,
        storage=storage,
        salt="0x" + "00" * 32,
    )


class TestSchemeHooksOnPaymentResponse:
    def test_delegates_to_update_channel_from_settle(self):
        signer = _signer()
        storage = InMemoryClientChannelStorage()
        client = BatchSettlementEvmScheme(signer, BatchSettlementEvmSchemeOptions(storage=storage))
        requirements = _requirements(amount="1000")
        channel_id = compute_channel_id(
            build_channel_config(_deps(signer, storage), requirements), NETWORK
        )
        storage.set(
            channel_id.lower(),
            BatchSettlementClientContext(
                balance="9000",
                charged_cumulative_amount="0",
            ),
        )

        client.scheme_hooks.on_payment_response(
            PaymentResponseContext(
                payment_payload=_make_payment_payload({"type": "voucher"}),
                requirements=requirements,
                settle_response=_make_settle(
                    signer.address,
                    {
                        "chargedAmount": "1000",
                        "channelState": {
                            "channelId": channel_id,
                            "chargedCumulativeAmount": "1000",
                            "balance": "9000",
                        },
                    },
                ),
            )
        )

        ctx = storage.get(channel_id.lower())
        assert ctx is not None
        assert ctx.charged_cumulative_amount == "1000"
        assert ctx.balance == "9000"

    def test_ignores_inflated_server_cumulative_so_the_next_voucher_is_not_the_remaining_escrow(
        self,
    ):
        signer = _signer()
        storage = InMemoryClientChannelStorage()
        client = BatchSettlementEvmScheme(signer, BatchSettlementEvmSchemeOptions(storage=storage))
        requirements = _requirements(amount="10000")
        channel_id = compute_channel_id(
            build_channel_config(_deps(signer, storage), requirements), NETWORK
        )
        storage.set(
            channel_id.lower(),
            BatchSettlementClientContext(
                balance="50000",
                charged_cumulative_amount="0",
            ),
        )

        client.scheme_hooks.on_payment_response(
            PaymentResponseContext(
                payment_payload=_make_payment_payload({"type": "voucher"}),
                requirements=requirements,
                settle_response=_make_settle(
                    signer.address,
                    {
                        "chargedAmount": "10000",
                        "channelState": {
                            "channelId": channel_id,
                            "chargedCumulativeAmount": "40000",
                            "balance": "50000",
                        },
                    },
                ),
            )
        )

        ctx = storage.get(channel_id.lower())
        assert ctx is not None
        assert ctx.charged_cumulative_amount == "0"
        assert ctx.balance == "50000"

        result = client.create_payment_payload(requirements)
        assert is_voucher_payload(result)
        assert result["voucher"]["maxClaimableAmount"] == "10000"


class TestBuildChannelConfig:
    def test_build_channel_config_uses_signer_address(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer)
        config = s.build_channel_config(_requirements())
        # Payer == signer (checksummed)
        assert config.payer.lower() == signer.address.lower()
        assert config.token.lower() == TOKEN.lower()

    def _managed_extra(self, **extra) -> dict:
        return {"receiverAuthorizer": RECEIVER_AUTHORIZER, "voucherManager": "facilitator", **extra}

    def test_managed_refund_authorizer_is_packed_into_salt(self):
        refund_authorizer = "0x" + "ab" * 20
        s = BatchSettlementEvmScheme(_signer(), BatchSettlementEvmSchemeOptions(salt=5))
        config = s.build_channel_config(
            _requirements(extra=self._managed_extra(refundAuthorizer=refund_authorizer))
        )
        assert config.salt == "0x" + "00" * 11 + "05" + "ab" * 20

    @pytest.mark.parametrize(
        "extra",
        [
            {"receiverAuthorizer": RECEIVER_AUTHORIZER, "refundAuthorizer": "0x" + "ab" * 20},
            {"receiverAuthorizer": RECEIVER_AUTHORIZER, "voucherManager": "facilitator"},
            {
                "receiverAuthorizer": RECEIVER_AUTHORIZER,
                "voucherManager": "facilitator",
                "refundAuthorizer": "0x" + "00" * 20,
            },
        ],
    )
    def test_salt_is_unpacked_without_managed_refund_authorizer(self, extra):
        s = BatchSettlementEvmScheme(_signer(), BatchSettlementEvmSchemeOptions(salt=5))
        config = s.build_channel_config(_requirements(extra=extra))
        assert config.salt == "0x" + "00" * 31 + "05"


class TestDepositPolicyConstruction:
    def test_policy_alone_accepted(self):
        signer = _signer()
        s = BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=7))
        assert s.scheme == SCHEME_BATCH_SETTLEMENT

    def test_invalid_policy_rejected(self):
        signer = _signer()
        with pytest.raises(ValueError):
            BatchSettlementEvmScheme(signer, BatchSettlementDepositPolicy(deposit_multiplier=2))
