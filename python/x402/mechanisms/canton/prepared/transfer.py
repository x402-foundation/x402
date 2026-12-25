"""The transfer inside a prepared transaction, and the proof that it does nothing else.

The payer runs these checks before it signs bytes that its participant or a relay built, the
facilitator before it relays bytes that a payer signed.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Iterator
from dataclasses import dataclass

from ..constants import (
    ERR_AMOUNT_MISMATCH,
    ERR_EXPIRED,
    ERR_INSTRUMENT_ID_MISMATCH,
    ERR_INSUFFICIENT_INPUTS,
    ERR_MEMO_MISMATCH,
    ERR_MERCHANT_MISMATCH,
    MEMO_META_KEY,
)
from ..errors import MalformedPayloadError, PaymentRejectedError
from ..types import InstrumentId
from .transaction import (
    Create,
    Exercise,
    Fetch,
    InputContract,
    Node,
    PreparedTransaction,
    Rollback,
    ValueKind,
)

PREAPPROVAL_TEMPLATE = "Splice.AmuletRules:TransferPreapproval"
TRANSFER_RULE_TEMPLATE = "Utility.Registry.V0.Rule.Transfer:TransferRule"
REGISTRY_HOLDING_TEMPLATE = "Utility.Registry.Holding.V0.Holding:Holding"
SEND_CHOICE = "TransferPreapproval_Send"
SEND_V2_CHOICE = "TransferPreapproval_SendV2"
DIRECT_TRANSFER_CHOICE = "TransferRule_DirectTransfer"

_TRANSFER_CHOICE = "TransferFactory_Transfer"

# What a transfer may exercise below its root, and on which templates. Every template has Archive.
_CONSEQUENCES = {
    SEND_CHOICE: (PREAPPROVAL_TEMPLATE,),
    SEND_V2_CHOICE: (PREAPPROVAL_TEMPLATE,),
    DIRECT_TRANSFER_CHOICE: (TRANSFER_RULE_TEMPLATE,),
    "EventLog_HoldingsChange": (
        "Splice.ExternalPartyConfigState:ExternalPartyConfigState",
        "Splice.AmuletEventLog:AmuletEventLog",
        # A registry token logs on the holding, or on the rule if the holding has a label.
        REGISTRY_HOLDING_TEMPLATE,
        TRANSFER_RULE_TEMPLATE,
    ),
}

# The contracts that name a preapproval's provider: the preapproval itself, the provider's
# featured app right and the activity marker it earns.
_PROVIDER_TEMPLATES = (
    PREAPPROVAL_TEMPLATE,
    "Splice.Amulet:FeaturedAppRight",
    "Splice.Amulet:FeaturedAppActivityMarker",
)

_PHYSICAL_SUFFIX = re.compile(r"::[0-9]+-[0-9]+")
_DAY_MS = 24 * 60 * 60 * 1000


@dataclass(frozen=True)
class TransferIntent:
    """What a prepared transaction must carry.

    Attributes:
        sender: The payer party, which must also be the only submitter.
        receiver: The merchant party.
        amount: Atomic units.
        memo: The x402.memo entry the transfer must have, if any.
        synchronizer_ids: Ids that must all name the transaction's synchronizer.
        trusted_parties: Registry parties that may take part besides the instrument admin.
    """

    sender: str
    receiver: str
    amount: int
    instrument: InstrumentId
    memo: str | None = None
    synchronizer_ids: tuple[object, ...] = ()
    trusted_parties: Collection[str] = ()


@dataclass(frozen=True)
class Transfer:
    """The transfer a payment makes.

    Attributes:
        factory_id: The contract it is exercised on.
        amount: Atomic units.
        input_ids: The holdings it spends.
        execute_before_ms: Its deadline, in milliseconds since the epoch.
    """

    factory_id: str
    sender: str
    receiver: str
    amount: int
    instrument: InstrumentId
    input_ids: tuple[str, ...]
    execute_before_ms: int
    memo: str | None


def assert_transfer(
    transaction: PreparedTransaction, intent: TransferIntent, now_ms: int
) -> Transfer:
    """Prove that a transaction is the intended transfer and nothing else, and return it.

    Raises:
        PaymentRejectedError: The first check that failed.
    """
    root = _root_exercise(transaction)
    transfer = _read_transfer(root)
    _check_intent(transfer, intent)
    _check_metadata(transaction, intent, now_ms)
    _check_parties(transaction, root, transfer, intent)
    _check_authority(transaction, transfer)
    return transfer


def delivering_preapproval(
    transaction: PreparedTransaction, transfer: Transfer, choices: Collection[str]
) -> InputContract | None:
    """Return the preapproval that delivers a Canton Coin transfer to its receiver.

    It must be the only one the transaction uses, be signed by exactly its DSO, receiver and
    provider, and be exercised with one of the choices.
    """
    preapprovals = [
        contract
        for contract in transaction.input_contracts.values()
        if contract.template.qualified_name == PREAPPROVAL_TEMPLATE
    ]
    if len(preapprovals) != 1:
        return None
    preapproval = preapprovals[0]
    dso = preapproval.argument.party(0, "dso")
    receiver = preapproval.argument.party(1, "receiver")
    provider = preapproval.argument.party(2, "provider")
    exercised = any(
        exercise.contract_id == preapproval.contract_id and exercise.choice in choices
        for exercise in transaction.exercises()
    )
    if (
        exercised
        and (dso, receiver) == (transfer.instrument.admin, transfer.receiver)
        and set(preapproval.signatories) == {dso, receiver, provider}
    ):
        return preapproval
    return None


def _root_exercise(transaction: PreparedTransaction) -> Exercise:
    root = transaction.nodes[transaction.roots[0]] if len(transaction.roots) == 1 else None
    if not isinstance(root, Exercise) or root.choice != _TRANSFER_CHOICE:
        raise MalformedPayloadError(f"the transaction is not one {_TRANSFER_CHOICE}")
    if any(isinstance(node, Rollback) for node in transaction.nodes.values()):
        # What is under it is undone, so it would prove nothing. No genuine transfer has one.
        raise MalformedPayloadError("the transaction contains a rollback")
    for exercise in transaction.exercises():
        template = exercise.template.qualified_name
        if (
            exercise is not root
            and exercise.choice != "Archive"
            and template not in _CONSEQUENCES.get(exercise.choice, ())
        ):
            raise MalformedPayloadError(
                f"the transfer exercises {exercise.choice!r} on {template!r}"
            )
    return root


def _read_transfer(root: Exercise) -> Transfer:
    transfer = root.argument.field(1, "transfer")
    instrument = transfer.field(3, "instrumentId")
    inputs = transfer.field(6, "inputHoldingCids").expect(ValueKind.LIST)
    meta = transfer.field(7, "meta").field(0, "values").expect(ValueKind.TEXT_MAP)
    memo = dict(zip(meta.labels, meta.items, strict=True)).get(MEMO_META_KEY)
    return Transfer(
        factory_id=root.contract_id,
        sender=transfer.party(0, "sender"),
        receiver=transfer.party(1, "receiver"),
        amount=transfer.decimal(2, "amount"),
        instrument=InstrumentId(
            admin=instrument.party(0, "admin"),
            id=instrument.field(1, "id").expect(ValueKind.TEXT).text,
        ),
        input_ids=tuple(item.expect(ValueKind.CONTRACT_ID).text for item in inputs.items),
        execute_before_ms=transfer.time_ms(5, "executeBefore"),
        memo=None if memo is None else memo.expect(ValueKind.TEXT).text,
    )


def _check_intent(transfer: Transfer, intent: TransferIntent) -> None:
    if not transfer.input_ids or len(set(transfer.input_ids)) != len(transfer.input_ids):
        raise PaymentRejectedError(
            ERR_INSUFFICIENT_INPUTS, "the transfer needs distinct input holdings"
        )
    if intent.memo and transfer.memo != intent.memo:
        raise PaymentRejectedError(
            ERR_MEMO_MISMATCH, f"the transfer carries memo {transfer.memo!r}"
        )
    if transfer.amount != intent.amount:
        raise PaymentRejectedError(
            ERR_AMOUNT_MISMATCH, f"the transfer moves {transfer.amount}, not {intent.amount}"
        )
    if transfer.receiver != intent.receiver:
        raise PaymentRejectedError(ERR_MERCHANT_MISMATCH, f"the transfer pays {transfer.receiver}")
    if transfer.instrument != intent.instrument:
        raise PaymentRejectedError(
            ERR_INSTRUMENT_ID_MISMATCH, f"the transfer moves {transfer.instrument}"
        )
    if transfer.sender != intent.sender:
        raise MalformedPayloadError(f"the transfer spends from {transfer.sender}")
    if transfer.instrument.admin in (intent.sender, intent.receiver):
        raise PaymentRejectedError(
            ERR_MERCHANT_MISMATCH, "the instrument admin is a transfer party"
        )


def _check_metadata(transaction: PreparedTransaction, intent: TransferIntent, now_ms: int) -> None:
    for expected in intent.synchronizer_ids:
        if not _names_synchronizer(transaction.synchronizer_id, expected):
            raise MalformedPayloadError(
                f"the transaction is for synchronizer {transaction.synchronizer_id}"
            )
    if abs(transaction.preparation_time // 1000 - now_ms) > _DAY_MS:
        raise MalformedPayloadError("the transaction was not prepared within a day of now")
    for latest in (transaction.max_record_time, transaction.max_ledger_effective_time):
        if latest is not None and latest // 1000 <= now_ms:
            raise PaymentRejectedError(ERR_EXPIRED, "the transaction can no longer commit")
    earliest = transaction.min_ledger_effective_time
    if earliest is not None and earliest // 1000 > now_ms + _DAY_MS:
        raise PaymentRejectedError(ERR_EXPIRED, "the transaction cannot commit within a day")
    if set(transaction.act_as) != {intent.sender}:
        raise MalformedPayloadError("the sender is not the only submitter")


def _names_synchronizer(signed: str, expected: object) -> bool:
    """Whether a signed id is the expected one or its physical form, "<id>::<version>-<serial>"."""
    if not isinstance(expected, str) or not expected or not signed.startswith(expected):
        return False
    suffix = signed.removeprefix(expected)
    return not suffix or _PHYSICAL_SUFFIX.fullmatch(suffix) is not None


def _check_parties(
    transaction: PreparedTransaction, root: Exercise, transfer: Transfer, intent: TransferIntent
) -> None:
    """Refuse a party without a part in this transfer, wherever the transaction names it."""
    admin = transfer.instrument.admin
    sides = {transfer.sender, transfer.receiver}
    roles = {*sides, admin, *intent.trusted_parties}
    preapproval = delivering_preapproval(transaction, transfer, (SEND_CHOICE, SEND_V2_CHOICE))
    provider = set() if preapproval is None else {preapproval.argument.party(2, "provider")}

    # The argument names the admin twice, as expectedAdmin and in the instrument id.
    named = list(root.argument.parties())
    foreign = set(named) - sides - ({admin} if named.count(admin) <= 2 else set())
    for node in (*transaction.nodes.values(), *transaction.input_contracts.values()):
        foreign.update(set(_listed_parties(node)) - roles - provider)
        if isinstance(node, Create):
            names_provider = node.template.qualified_name in _PROVIDER_TEMPLATES
            allowed = roles | provider if names_provider else roles
            foreign.update(set(node.argument.parties()) - allowed)
        elif isinstance(node, Exercise):
            if node is not root:
                foreign.update(set(node.argument.parties()) - roles)
            if node.result is not None:
                foreign.update(set(node.result.parties()) - roles)
    if foreign:
        raise MalformedPayloadError(
            f"the transaction names other parties: {', '.join(sorted(foreign))}"
        )


def _check_authority(transaction: PreparedTransaction, transfer: Transfer) -> None:
    """Refuse to create or archive a contract that the payer signs without the instrument admin.

    The factory's code acts for the payer, and a registry token's factory is a contract of the
    merchant. The admin's signature is the one that such code cannot add.
    """
    for node in transaction.nodes.values():
        if (
            (isinstance(node, Create) or (isinstance(node, Exercise) and node.choice == "Archive"))
            and transfer.sender in node.signatories
            and transfer.instrument.admin not in node.signatories
        ):
            raise MalformedPayloadError(
                f"the transfer changes a {node.template.qualified_name} of the payer"
            )


def _listed_parties(node: Node) -> Iterator[str]:
    """The parties of a node or input contract outside its values."""
    if isinstance(node, Rollback):
        return
    yield from node.signatories
    yield from node.stakeholders
    yield from node.key_parties
    if isinstance(node, (Fetch, Exercise)):
        yield from node.acting_parties
    if isinstance(node, Exercise):
        yield from node.observers
