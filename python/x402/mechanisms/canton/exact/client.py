"""Canton client implementation for the Exact payment scheme (V2)."""

from __future__ import annotations

import time
from collections.abc import Collection, Mapping
from typing import Any

from ....schemas import PaymentRequirements
from ..constants import CANTON_COIN_INSTRUMENT_ID, SCHEME_EXACT
from ..default_assets import find_default_asset
from ..prepared.transaction import PreparedTransaction
from ..prepared.transfer import TransferIntent, assert_transfer
from ..signer import ClientCantonSigner, TransferRequest
from ..types import InstrumentId
from ..utils import parse_atomic_amount
from .settlement_path import prove_settlement_path

DEFAULT_EXECUTE_BEFORE_SECONDS = 60

# Until its deadline passes, whoever holds a signed transfer can execute it.
DEFAULT_MAX_EXECUTE_BEFORE_SECONDS = 600

# How much later than asked the deadline may be: the signer may prepare by another clock.
_DEADLINE_ALLOWANCE_MS = 60_000


class ExactCantonScheme:
    """Create signed, unsubmitted transfers from the payer to the merchant."""

    scheme = SCHEME_EXACT
    find_default_asset = staticmethod(find_default_asset)

    def __init__(
        self,
        signer: ClientCantonSigner,
        *,
        registry_trusted_parties: Mapping[str, Collection[str]] | None = None,
        max_execute_before_seconds: float = DEFAULT_MAX_EXECUTE_BEFORE_SECONDS,
    ):
        """Initialize the client with the payer's signer.

        Args:
            signer: Prepares transfers on the payer's participant and signs them.
            registry_trusted_parties: By instrument admin, the registry parties that may take
                part in a transfer of its tokens besides the admin.
            max_execute_before_seconds: The longest deadline to sign, whatever the
                requirements ask for.
        """
        self._signer = signer
        self._trusted_parties = dict(registry_trusted_parties or {})
        self._max_execute_before_seconds = max_execute_before_seconds

    def create_payment_payload(self, requirements: PaymentRequirements) -> dict[str, Any]:
        """Prepare the required transfer, check that it is nothing else and sign it.

        Args:
            requirements: The merchant's terms. extra.instrumentId names the token to pay.

        Returns:
            The signed transaction, its hash and the signature.

        Raises:
            ValueError: The requirements are unusable, the holdings do not cover the amount, or
                the participant prepared another transfer than the required one.
            LedgerError: The participant, Scan or the token registry refused or failed.
        """
        extra = requirements.extra
        instrument = InstrumentId.from_extra(extra)
        if instrument is None:
            raise ValueError("Canton payment requirements need extra.instrumentId {admin, id}")
        _check_asset(requirements, instrument)
        amount = parse_atomic_amount(requirements.amount)
        memo = extra.get("memo")
        if not isinstance(memo, str):
            memo = None
        seconds = min(_execute_before_seconds(extra), self._max_execute_before_seconds)
        prepared = self._signer.prepare_transfer(
            TransferRequest(
                receiver=requirements.pay_to,
                amount=amount,
                instrument=instrument,
                execute_before_seconds=seconds,
                memo=memo,
            )
        )
        intent = TransferIntent(
            sender=self._signer.party,
            receiver=requirements.pay_to,
            amount=amount,
            instrument=instrument,
            memo=memo,
            synchronizer_ids=((extra["synchronizerId"],) if "synchronizerId" in extra else ()),
            trusted_parties=self._trusted_parties.get(instrument.admin, ()),
        )
        transaction = PreparedTransaction.decode(prepared)
        now_ms = int(time.time() * 1000)
        transfer = assert_transfer(transaction, intent, now_ms)
        prove_settlement_path(transaction, transfer, (instrument.admin,), now_ms)
        if transfer.execute_before_ms > now_ms + seconds * 1000 + _DEADLINE_ALLOWANCE_MS:
            raise ValueError("the prepared transfer has a later deadline than the asked one")
        return self._signer.sign_prepared(prepared).to_dict()


def _execute_before_seconds(extra: dict[str, Any]) -> float:
    seconds: Any = extra.get("executeBeforeSeconds")
    if type(seconds) in (int, float) and seconds > 0:
        return float(seconds)
    return DEFAULT_EXECUTE_BEFORE_SECONDS


def _check_asset(requirements: PaymentRequirements, instrument: InstrumentId) -> None:
    """Refuse an asset that names another token than extra.instrumentId, the one that is paid.

    Spend controls go by the asset.
    """
    asset = requirements.asset
    if "::" in asset:
        matches = asset == str(instrument)
    elif find_default_asset(asset, requirements.network) is not None:
        matches = instrument.id == CANTON_COIN_INSTRUMENT_ID
    else:
        matches = asset == instrument.id
    if not matches:
        raise ValueError(f"asset {asset!r} does not name extra.instrumentId {instrument}")
