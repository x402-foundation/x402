"""Checks that a transaction is the intended transfer and nothing else."""

from dataclasses import replace

import pytest

from x402.mechanisms.canton.constants import (
    ERR_AMOUNT_MISMATCH,
    ERR_EXPIRED,
    ERR_INSTRUMENT_ID_MISMATCH,
    ERR_INSUFFICIENT_INPUTS,
    ERR_MALFORMED_PAYLOAD,
    ERR_MEMO_MISMATCH,
    ERR_MERCHANT_MISMATCH,
)
from x402.mechanisms.canton.errors import PaymentRejectedError
from x402.mechanisms.canton.prepared.transaction import Exercise, Rollback, Value, ValueKind
from x402.mechanisms.canton.prepared.transfer import (
    PREAPPROVAL_TEMPLATE,
    SEND_CHOICE,
    TRANSFER_RULE_TEMPLATE,
    assert_transfer,
)
from x402.mechanisms.canton.types import InstrumentId

from .helpers import (
    CANTON_COIN,
    PROVIDER,
    REGISTRY_TOKEN,
    SELF_PROVIDED,
    STRANGER,
    SYNCHRONIZER,
    party,
    with_contract,
    with_item,
    with_node,
)

DAY_MS = 24 * 60 * 60 * 1000

# Nodes of the Canton Coin transfer.
ROOT, FETCH, SEND, ARCHIVE, MARKER, HOLDING = "0", "1", "4", "8", "9", "10"

# Items of the root's argument, {expectedAdmin, transfer, extraArgs}.
SENDER, AMOUNT, INPUTS, META = (1, 0), (1, 2), (1, 6), (1, 7, 0)

COIN = CANTON_COIN.transaction
ARGUMENT = COIN.nodes[ROOT].argument


def with_argument(path, value):
    return with_node(COIN, ROOT, argument=with_item(ARGUMENT, path, value))


def with_memo(memo: Value):
    return with_argument(META, Value(ValueKind.TEXT_MAP, labels=("x402.memo",), items=(memo,)))


def reason(transaction, intent=None, now_ms=CANTON_COIN.now_ms) -> str:
    with pytest.raises(PaymentRejectedError) as rejected:
        assert_transfer(transaction, intent or CANTON_COIN.intent(), now_ms)
    return rejected.value.reason


@pytest.mark.parametrize("payment", [CANTON_COIN, SELF_PROVIDED, REGISTRY_TOKEN])
def test_accepts_the_intended_transfer(payment):
    transfer = assert_transfer(payment.transaction, payment.intent(), payment.now_ms)
    assert (transfer.sender, transfer.receiver) == (payment.payer, payment.merchant)
    assert (transfer.amount, transfer.instrument) == (payment.amount, payment.instrument)
    assert transfer.factory_id in payment.transaction.input_contracts
    assert transfer.memo is None


@pytest.mark.parametrize(
    "changes, expected",
    [
        ({"amount": CANTON_COIN.amount + 1}, ERR_AMOUNT_MISMATCH),
        ({"receiver": STRANGER}, ERR_MERCHANT_MISMATCH),
        ({"instrument": InstrumentId(STRANGER, "Amulet")}, ERR_INSTRUMENT_ID_MISMATCH),
        ({"instrument": replace(CANTON_COIN.instrument, id="Other")}, ERR_INSTRUMENT_ID_MISMATCH),
        ({"sender": STRANGER}, ERR_MALFORMED_PAYLOAD),
        ({"memo": "order-1"}, ERR_MEMO_MISMATCH),
    ],
)
def test_refuses_another_transfer(changes, expected):
    assert reason(COIN, CANTON_COIN.intent(**changes)) == expected


def test_memo():
    intent = CANTON_COIN.intent(memo="order-1")
    paid = with_memo(Value(ValueKind.TEXT, text="order-1"))
    assert assert_transfer(paid, intent, CANTON_COIN.now_ms).memo == "order-1"
    assert assert_transfer(paid, CANTON_COIN.intent(), CANTON_COIN.now_ms).memo == "order-1"
    assert reason(with_memo(Value(ValueKind.TEXT, text="order-2")), intent) == ERR_MEMO_MISMATCH
    assert reason(with_memo(Value(ValueKind.UNIT)), intent) == ERR_MALFORMED_PAYLOAD


def test_the_admin_cannot_be_a_transfer_party():
    admin = CANTON_COIN.instrument.admin
    transaction = replace(with_argument(SENDER, party(admin)), act_as=(admin,))
    assert reason(transaction, CANTON_COIN.intent(sender=admin)) == ERR_MERCHANT_MISMATCH


@pytest.mark.parametrize("copies", [0, 2])
def test_needs_distinct_inputs(copies):
    [holding] = ARGUMENT.items[1].items[6].items
    transaction = with_argument(INPUTS, Value(ValueKind.LIST, items=(holding,) * copies))
    assert reason(transaction) == ERR_INSUFFICIENT_INPUTS


@pytest.mark.parametrize(
    "transaction",
    [
        replace(COIN, roots=("0", "1")),
        replace(COIN, roots=()),
        replace(COIN, roots=(FETCH,)),
        with_node(COIN, ROOT, choice="TransferFactory_PublicFetch"),
        with_node(COIN, SEND, choice="TransferPreapproval_Cancel"),
        with_node(COIN, SEND, template=COIN.nodes[ARCHIVE].template),
        with_node(COIN, ARCHIVE, choice="Amulet_Expire"),
        with_node(COIN, ARCHIVE, choice="TransferFactory_Transfer"),
        with_argument(AMOUNT, Value(ValueKind.NUMERIC, text="-0.0001000000")),
        with_argument(AMOUNT, Value(ValueKind.TEXT, text="0.0001000000")),
        with_argument((1,), Value(ValueKind.UNIT)),
        replace(COIN, nodes={**COIN.nodes, "12": Rollback(children=(HOLDING,))}),
    ],
    ids=[
        "two roots",
        "no root",
        "a fetch as the root",
        "another root choice",
        "another choice on the preapproval",
        "a send on another template",
        "another choice on the holding",
        "a second transfer",
        "a negative amount",
        "a text amount",
        "no transfer",
        "a rollback",
    ],
)
def test_refuses_anything_but_one_transfer(transaction):
    assert reason(transaction) == ERR_MALFORMED_PAYLOAD


def test_holdings_changes_are_logged_on_their_own_contracts_only():
    logged = replace(
        COIN.nodes[ARCHIVE],
        choice="EventLog_HoldingsChange",
        template=COIN.nodes["2"].template,
    )
    transaction = replace(COIN, nodes={**COIN.nodes, ARCHIVE: logged})
    assert_transfer(transaction, CANTON_COIN.intent(), CANTON_COIN.now_ms)
    elsewhere = replace(logged, template=COIN.nodes[ARCHIVE].template)
    assert reason(replace(COIN, nodes={**COIN.nodes, ARCHIVE: elsewhere})) == ERR_MALFORMED_PAYLOAD


def test_a_labelled_holding_is_logged_on_the_transfer_rule():
    transaction = REGISTRY_TOKEN.transaction
    [rule] = {
        exercise.template
        for exercise in transaction.exercises()
        if exercise.template.qualified_name == TRANSFER_RULE_TEMPLATE
    }
    logged = {
        node_id: replace(node, template=rule)
        for node_id, node in transaction.nodes.items()
        if isinstance(node, Exercise) and node.choice == "EventLog_HoldingsChange"
    }
    assert logged
    assert_transfer(
        replace(transaction, nodes={**transaction.nodes, **logged}),
        REGISTRY_TOKEN.intent(),
        REGISTRY_TOKEN.now_ms,
    )


@pytest.mark.parametrize("expected", [SYNCHRONIZER, COIN.synchronizer_id])
def test_accepts_both_forms_of_the_synchronizer_id(expected):
    assert_transfer(COIN, CANTON_COIN.intent(synchronizer_ids=(expected,)), CANTON_COIN.now_ms)


@pytest.mark.parametrize(
    "expected", ["", None, 1, SYNCHRONIZER[:-1], SYNCHRONIZER + "::35", SYNCHRONIZER + "::35-6"]
)
def test_refuses_another_synchronizer(expected):
    intent = CANTON_COIN.intent(synchronizer_ids=(SYNCHRONIZER, expected))
    assert reason(COIN, intent) == ERR_MALFORMED_PAYLOAD


@pytest.mark.parametrize(
    "transaction, now_ms, expected",
    [
        (COIN, CANTON_COIN.now_ms + 2 * DAY_MS, ERR_MALFORMED_PAYLOAD),
        (COIN, CANTON_COIN.now_ms - 2 * DAY_MS, ERR_MALFORMED_PAYLOAD),
        (COIN, COIN.max_ledger_effective_time // 1000, ERR_EXPIRED),
        (replace(COIN, max_record_time=CANTON_COIN.now_ms * 1000), CANTON_COIN.now_ms, ERR_EXPIRED),
        (
            replace(COIN, min_ledger_effective_time=(CANTON_COIN.now_ms + 2 * DAY_MS) * 1000),
            CANTON_COIN.now_ms,
            ERR_EXPIRED,
        ),
    ],
    ids=["old", "from the future", "past its ledger time", "past its record time", "too early"],
)
def test_refuses_a_transaction_that_cannot_commit_now(transaction, now_ms, expected):
    assert reason(transaction, now_ms=now_ms) == expected


@pytest.mark.parametrize("act_as", [(), (STRANGER,), (CANTON_COIN.payer, STRANGER)])
def test_the_payer_is_the_only_submitter(act_as):
    assert reason(replace(COIN, act_as=act_as)) == ERR_MALFORMED_PAYLOAD


@pytest.mark.parametrize(
    "transaction",
    [
        with_node(COIN, ROOT, signatories=(STRANGER,)),
        with_node(COIN, SEND, acting_parties=(STRANGER,)),
        with_node(COIN, SEND, observers=(STRANGER,)),
        with_node(COIN, SEND, argument=party(STRANGER)),
        with_node(COIN, SEND, result=party(STRANGER)),
        with_node(COIN, FETCH, stakeholders=(STRANGER,)),
        with_node(COIN, FETCH, acting_parties=(STRANGER,)),
        with_node(COIN, FETCH, key_parties=(STRANGER,)),
        with_node(COIN, HOLDING, argument=party(STRANGER)),
        with_node(COIN, MARKER, argument=party(STRANGER)),
        with_contract(COIN, PREAPPROVAL_TEMPLATE, stakeholders=(STRANGER,)),
        with_argument((2,), party(STRANGER)),
        # Only the contracts that carry the provider's own role may name it in their values.
        with_node(COIN, HOLDING, argument=party(PROVIDER)),
        with_node(COIN, SEND, result=party(PROVIDER)),
        # The admin has no part beyond expectedAdmin and the instrument id.
        with_argument((2,), party(CANTON_COIN.instrument.admin)),
    ],
)
def test_refuses_foreign_parties(transaction):
    assert reason(transaction) == ERR_MALFORMED_PAYLOAD


def test_registry_parties_must_be_trusted():
    intent = REGISTRY_TOKEN.intent(trusted_parties=REGISTRY_TOKEN.trusted_parties[:1])
    outcome = reason(REGISTRY_TOKEN.transaction, intent, REGISTRY_TOKEN.now_ms)
    assert outcome == ERR_MALFORMED_PAYLOAD


def test_the_provider_takes_part_only_through_its_preapproval():
    unused = with_node(COIN, SEND, contract_id="00")
    assert reason(unused) == ERR_MALFORMED_PAYLOAD
    first_version = with_node(COIN, SEND, choice=SEND_CHOICE)
    assert_transfer(first_version, CANTON_COIN.intent(), CANTON_COIN.now_ms)


@pytest.mark.parametrize("node_id", [HOLDING, ARCHIVE], ids=["create", "archive"])
def test_changes_no_contract_that_the_payer_signs_without_the_admin(node_id):
    """The factory's code has the payer's authority and may not be the instrument admin's."""
    changed = with_node(COIN, node_id, signatories=(CANTON_COIN.payer, CANTON_COIN.merchant))
    assert reason(changed) == ERR_MALFORMED_PAYLOAD
