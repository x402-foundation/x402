"""Proof that a transfer settles at once and spends only the payer's own holdings.

The contracts a transaction uses travel with it as input contracts. The payer's signature covers
them and the confirming participants authenticate each against its contract id, so a payload that
misstates one cannot execute. Whether they are still active is decided at execution.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterator
from contextlib import contextmanager

from ..constants import ERR_INSUFFICIENT_INPUTS, ERR_PREAPPROVAL_MISSING
from ..errors import MalformedPayloadError, PaymentRejectedError
from ..prepared.transaction import InputContract, PreparedTransaction, ValueKind
from ..prepared.transfer import (
    DIRECT_TRANSFER_CHOICE,
    REGISTRY_HOLDING_TEMPLATE,
    SEND_V2_CHOICE,
    TRANSFER_RULE_TEMPLATE,
    Transfer,
    delivering_preapproval,
)

_AMULET_FACTORY = "Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules"
_AMULET_HOLDING = "Splice.Amulet:Amulet"
_REGISTRY_FACTORY = "Utility.Registry.App.V0.Model.TransferPreapproval:TransferPreapproval"


def prove_settlement_path(
    transaction: PreparedTransaction,
    transfer: Transfer,
    trusted_registries: Collection[str],
    now_ms: int,
) -> str | None:
    """Prove that a transfer delivers directly to its receiver and is covered by its inputs.

    Args:
        transaction: The transaction that makes the transfer.
        transfer: The transfer, already matched with the payment requirements.
        trusted_registries: The admins whose registry tokens are accepted.
        now_ms: The time to prove it at, in milliseconds since the epoch.

    Returns:
        The provider of the preapproval that a Canton Coin transfer delivers through, None for a
        registry token.

    Raises:
        PaymentRejectedError: The transfer runs on an unknown factory, waits for the receiver to
            accept it, or is not covered by the payer's holdings.
    """
    factory = transaction.input_contracts.get(transfer.factory_id)
    provider: str | None = None
    if factory is not None and _is_amulet_factory(factory, transfer):
        with _unreadable_as(ERR_PREAPPROVAL_MISSING):
            provider = _preapproval_provider(transaction, transfer, now_ms)
        read_amount = _amulet_amount
    elif factory is not None and _is_registry_factory(factory, transfer, trusted_registries):
        with _unreadable_as(ERR_PREAPPROVAL_MISSING):
            _check_direct_transfer(transaction, transfer.instrument.admin)
        read_amount = _registry_amount
    else:
        raise MalformedPayloadError("the transfer does not run on its instrument's factory")
    with _unreadable_as(ERR_INSUFFICIENT_INPUTS):
        _check_inputs(transaction, transfer, read_amount)
    return provider


@contextmanager
def _unreadable_as(reason: str) -> Iterator[None]:
    """Reject a contract without the expected fields for the reason it was read for."""
    try:
        yield
    except MalformedPayloadError as exc:
        raise PaymentRejectedError(reason, exc.detail) from exc


def _is_amulet_factory(factory: InputContract, transfer: Transfer) -> bool:
    """Whether this is Canton Coin's factory, which the DSO alone signs."""
    return factory.template.qualified_name == _AMULET_FACTORY and set(factory.signatories) == {
        transfer.instrument.admin
    }


def _is_registry_factory(
    factory: InputContract, transfer: Transfer, trusted_registries: Collection[str]
) -> bool:
    """Whether this is the receiver's own preapproval for a token of a trusted registry."""
    admin, receiver = transfer.instrument.admin, transfer.receiver
    return (
        factory.template.qualified_name == _REGISTRY_FACTORY
        and admin in trusted_registries
        and set(factory.signatories) == {receiver}
        and factory.argument.party(1, "receiver") == receiver
        and factory.argument.party(2, "instrumentAdmin") == admin
    )


def _preapproval_provider(transaction: PreparedTransaction, transfer: Transfer, now_ms: int) -> str:
    """Return the provider of the live preapproval that a Canton Coin transfer goes through."""
    preapproval = delivering_preapproval(transaction, transfer, (SEND_V2_CHOICE,))
    if preapproval is None:
        raise PaymentRejectedError(
            ERR_PREAPPROVAL_MISSING, "the transfer does not go through the receiver's preapproval"
        )
    terms = preapproval.argument
    if not terms.time_ms(3, "validFrom") <= now_ms < terms.time_ms(5, "expiresAt"):
        raise PaymentRejectedError(
            ERR_PREAPPROVAL_MISSING, "the receiver's preapproval is not valid now"
        )
    return terms.party(2, "provider")


def _check_direct_transfer(transaction: PreparedTransaction, admin: str) -> None:
    """Check that the registrar's own rule makes this transfer without waiting for the receiver.

    The receiver alone signs the factory, so only the rule tells what is moved.
    """
    root, *consequences = transaction.exercises()
    moves = [exercise for exercise in consequences if exercise.choice == DIRECT_TRANSFER_CHOICE]
    rule = transaction.input_contracts.get(moves[0].contract_id) if len(moves) == 1 else None
    if (
        rule is not None
        and rule.template.qualified_name == TRANSFER_RULE_TEMPLATE
        and admin in rule.signatories
        and rule.argument.party(2, "registrar") == admin
        and moves[0].argument.field(0, "transfer") == root.argument.field(1, "transfer")
    ):
        return
    raise PaymentRejectedError(
        ERR_PREAPPROVAL_MISSING, "the transfer does not go through the registrar's direct rule"
    )


def _check_inputs(
    transaction: PreparedTransaction,
    transfer: Transfer,
    read_amount: Callable[[InputContract, Transfer], int | None],
) -> None:
    total = 0
    for contract_id in transfer.input_ids:
        holding = transaction.input_contracts.get(contract_id)
        amount = None if holding is None else read_amount(holding, transfer)
        if amount is None:
            raise PaymentRejectedError(
                ERR_INSUFFICIENT_INPUTS, f"input {contract_id} is not a holding of the payer"
            )
        total += amount
    if total < transfer.amount:
        raise PaymentRejectedError(
            ERR_INSUFFICIENT_INPUTS, f"the inputs hold {total}, less than {transfer.amount}"
        )


def _amulet_amount(holding: InputContract, transfer: Transfer) -> int | None:
    """The amount of the payer's Canton Coin holding, None for any other contract.

    A transfer charges no holding fee, so it can spend the initial amount in full.
    """
    terms = holding.argument
    if (
        _is_signed_holding(holding, _AMULET_HOLDING, transfer)
        and terms.party(0, "dso") == transfer.instrument.admin
        and terms.party(1, "owner") == transfer.sender
    ):
        return terms.field(2, "amount").decimal(0, "initialAmount")
    return None


def _registry_amount(holding: InputContract, transfer: Transfer) -> int | None:
    """The amount of the payer's holding of a registry token, None for any other contract."""
    terms = holding.argument
    if (
        _is_signed_holding(holding, REGISTRY_HOLDING_TEMPLATE, transfer)
        and terms.party(2, "registrar") == transfer.instrument.admin
        and terms.party(3, "owner") == transfer.sender
        and terms.field(4, "instrument").field(1, "id").expect(ValueKind.TEXT).text
        == transfer.instrument.id
    ):
        return terms.decimal(6, "amount")
    return None


def _is_signed_holding(contract: InputContract, template: str, transfer: Transfer) -> bool:
    """Whether exactly the instrument admin and the payer signed a contract of the template."""
    return contract.template.qualified_name == template and set(contract.signatories) == {
        transfer.instrument.admin,
        transfer.sender,
    }
