"""Proof that a transfer settles at once from the payer's own holdings."""

from dataclasses import replace

import pytest

from x402.mechanisms.canton.constants import (
    ERR_INSUFFICIENT_INPUTS,
    ERR_MALFORMED_PAYLOAD,
    ERR_PREAPPROVAL_MISSING,
)
from x402.mechanisms.canton.errors import PaymentRejectedError
from x402.mechanisms.canton.exact.settlement_path import prove_settlement_path
from x402.mechanisms.canton.prepared.transaction import Value, ValueKind
from x402.mechanisms.canton.prepared.transfer import (
    DIRECT_TRANSFER_CHOICE,
    PREAPPROVAL_TEMPLATE,
    SEND_CHOICE,
    TRANSFER_RULE_TEMPLATE,
    assert_transfer,
)

from .helpers import (
    CANTON_COIN,
    PROVIDER,
    REGISTRY_TOKEN,
    SELF_PROVIDED,
    STRANGER,
    contract_of,
    party,
    with_contract,
    with_item,
    with_node,
    without_contract,
)

COIN_FACTORY = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"
COIN_HOLDING = "Splice.Amulet:Amulet"
TOKEN_FACTORY = "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval"
TOKEN_HOLDING = "Utility.Registry.Holding.V0.Holding:Holding"

COIN = CANTON_COIN.transaction
TOKEN = REGISTRY_TOKEN.transaction
MOVED = TOKEN.nodes["1"].argument
UNREADABLE = Value(ValueKind.UNIT)


def prove(payment, transaction=None, trusted=None, now_ms=None, **changes):
    """Prove a changed transaction for the payment's own transfer."""
    transfer = assert_transfer(payment.transaction, payment.intent(), payment.now_ms)
    return prove_settlement_path(
        transaction or payment.transaction,
        replace(transfer, **changes),
        (payment.instrument.admin,) if trusted is None else trusted,
        now_ms or payment.now_ms,
    )


def reason(*args, **kwargs) -> str:
    with pytest.raises(PaymentRejectedError) as rejected:
        prove(*args, **kwargs)
    return rejected.value.reason


def edited(transaction, name, path, value):
    """Change a value inside the argument of an input contract."""
    argument = contract_of(transaction, name).argument
    return with_contract(transaction, name, argument=with_item(argument, path, value))


def time(ms: int) -> Value:
    return Value(ValueKind.TIMESTAMP, number=ms * 1000)


def decimal(text: str) -> Value:
    return Value(ValueKind.NUMERIC, text=text)


def test_names_the_provider_of_the_preapproval():
    assert prove(CANTON_COIN, trusted=()) == PROVIDER
    assert prove(SELF_PROVIDED, trusted=()) == SELF_PROVIDED.merchant
    assert prove(REGISTRY_TOKEN) is None


@pytest.mark.parametrize(
    "payment, transaction, trusted",
    [
        (CANTON_COIN, without_contract(COIN, COIN_FACTORY), None),
        (CANTON_COIN, with_contract(COIN, COIN_FACTORY, signatories=(STRANGER,)), None),
        (
            CANTON_COIN,
            with_contract(COIN, COIN_FACTORY, template=contract_of(COIN, COIN_HOLDING).template),
            None,
        ),
        (REGISTRY_TOKEN, None, ()),
        (REGISTRY_TOKEN, None, (STRANGER,)),
        (REGISTRY_TOKEN, with_contract(TOKEN, TOKEN_FACTORY, signatories=(STRANGER,)), None),
        (REGISTRY_TOKEN, edited(TOKEN, TOKEN_FACTORY, (1,), party(STRANGER)), None),
        (REGISTRY_TOKEN, edited(TOKEN, TOKEN_FACTORY, (2,), party(STRANGER)), None),
    ],
)
def test_the_factory_must_be_the_instrument_s_own(payment, transaction, trusted):
    assert reason(payment, transaction, trusted) == ERR_MALFORMED_PAYLOAD


@pytest.mark.parametrize(
    "transaction",
    [
        without_contract(COIN, PREAPPROVAL_TEMPLATE),
        with_node(COIN, "4", choice=SEND_CHOICE),
        with_node(COIN, "4", contract_id="00"),
        with_contract(COIN, PREAPPROVAL_TEMPLATE, signatories=(CANTON_COIN.instrument.admin,)),
        edited(COIN, PREAPPROVAL_TEMPLATE, (0,), party(STRANGER)),
        edited(COIN, PREAPPROVAL_TEMPLATE, (1,), party(STRANGER)),
        edited(COIN, PREAPPROVAL_TEMPLATE, (3,), time(CANTON_COIN.now_ms + 1)),
        edited(COIN, PREAPPROVAL_TEMPLATE, (5,), time(CANTON_COIN.now_ms)),
        edited(COIN, PREAPPROVAL_TEMPLATE, (), UNREADABLE),
        replace(
            COIN,
            input_contracts={
                **COIN.input_contracts,
                "00": replace(contract_of(COIN, PREAPPROVAL_TEMPLATE), contract_id="00"),
            },
        ),
    ],
    ids=[
        "none",
        "a choice that may wait for the receiver",
        "not exercised",
        "not signed by the receiver",
        "of another registry",
        "of another receiver",
        "not valid yet",
        "expired",
        "unreadable",
        "two",
    ],
)
def test_canton_coin_needs_the_receiver_s_live_preapproval(transaction):
    assert reason(CANTON_COIN, transaction) == ERR_PREAPPROVAL_MISSING


@pytest.mark.parametrize(
    "transaction",
    [
        with_node(TOKEN, "1", choice="TransferRule_TwoStepTransfer"),
        with_node(TOKEN, "1", contract_id="00"),
        with_contract(TOKEN, TRANSFER_RULE_TEMPLATE, signatories=(STRANGER,)),
        with_contract(
            TOKEN, TRANSFER_RULE_TEMPLATE, template=contract_of(TOKEN, TOKEN_HOLDING).template
        ),
        edited(TOKEN, TRANSFER_RULE_TEMPLATE, (2,), party(STRANGER)),
        edited(TOKEN, TRANSFER_RULE_TEMPLATE, (), UNREADABLE),
        with_node(TOKEN, "1", argument=with_item(MOVED, (0, 2), decimal("5000.0000000000"))),
        with_node(TOKEN, "1", argument=UNREADABLE),
        with_node(TOKEN, "8", choice=DIRECT_TRANSFER_CHOICE),
    ],
    ids=[
        "a rule that waits for the receiver",
        "not exercised",
        "not signed by the registrar",
        "another template",
        "of another registrar",
        "unreadable",
        "another transfer",
        "an unreadable transfer",
        "two transfers",
    ],
)
def test_registry_tokens_need_the_registrar_s_direct_rule(transaction):
    assert reason(REGISTRY_TOKEN, transaction) == ERR_PREAPPROVAL_MISSING


@pytest.mark.parametrize(
    "payment, transaction",
    [
        (CANTON_COIN, without_contract(COIN, COIN_HOLDING)),
        (CANTON_COIN, with_contract(COIN, COIN_HOLDING, signatories=(CANTON_COIN.payer,))),
        (
            CANTON_COIN,
            with_contract(COIN, COIN_HOLDING, template=contract_of(COIN, COIN_FACTORY).template),
        ),
        (CANTON_COIN, edited(COIN, COIN_HOLDING, (0,), party(STRANGER))),
        (CANTON_COIN, edited(COIN, COIN_HOLDING, (1,), party(STRANGER))),
        (CANTON_COIN, edited(COIN, COIN_HOLDING, (), UNREADABLE)),
        (REGISTRY_TOKEN, without_contract(TOKEN, TOKEN_HOLDING)),
        (REGISTRY_TOKEN, edited(TOKEN, TOKEN_HOLDING, (2,), party(STRANGER))),
        (REGISTRY_TOKEN, edited(TOKEN, TOKEN_HOLDING, (3,), party(STRANGER))),
        (
            REGISTRY_TOKEN,
            edited(TOKEN, TOKEN_HOLDING, (4, 1), Value(ValueKind.TEXT, text="Other")),
        ),
        (REGISTRY_TOKEN, edited(TOKEN, TOKEN_HOLDING, (), UNREADABLE)),
    ],
)
def test_inputs_must_be_holdings_of_the_payer(payment, transaction):
    assert reason(payment, transaction) == ERR_INSUFFICIENT_INPUTS


@pytest.mark.parametrize("payment", [CANTON_COIN, REGISTRY_TOKEN])
def test_inputs_must_cover_the_amount(payment):
    assert reason(payment, amount=10**30) == ERR_INSUFFICIENT_INPUTS
