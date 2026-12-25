"""Signer protocols of the Canton exact scheme."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Protocol

from .types import ExactCantonPayload, InstrumentId


@dataclass(frozen=True)
class TransferRequest:
    """The transfer the payer's participant is asked to prepare.

    Attributes:
        amount: Atomic units.
        execute_before_seconds: Deadline relative to now.
        memo: Written to the transfer's x402.memo meta entry.
    """

    receiver: str
    amount: int
    instrument: InstrumentId
    execute_before_seconds: float
    memo: str | None = None


class ClientCantonSigner(Protocol):
    """The payer's key and participant."""

    @property
    def party(self) -> str:
        """The payer party."""
        ...

    def prepare_transfer(self, request: TransferRequest) -> bytes:
        """Have the participant prepare the transfer, without submitting it."""
        ...

    def sign_prepared(self, prepared_transaction: bytes) -> ExactCantonPayload:
        """Sign the hash of these bytes, computed from them and never taken from a relay."""
        ...


@dataclass(frozen=True)
class SubmissionLookup:
    """What the ledger says about a submission.

    Attributes:
        status: "absent" means that a participant hosting the payer has neither a completion
            nor a transaction for it, "unknown" that the ledger gives no proof either way.
        update_id: The transaction of a committed submission.
        message: Why the ledger rejected the submission.
        absent_until_ms: The record time that the participant has seen of the synchronizer, in
            milliseconds since the epoch. An absent submission may still commit after it.
    """

    status: Literal["committed", "rejected", "absent", "unknown"]
    update_id: str = ""
    message: str = ""
    absent_until_ms: int = 0


class FacilitatorCantonSigner(Protocol):
    """The facilitator's participant."""

    def get_addresses(self) -> list[str]:
        """The parties this facilitator relays as, the advertised fee payer first."""
        ...

    def verify_signature(self, payload: ExactCantonPayload, payer: str) -> bytes | None:
        """Return the payer's Ed25519 key that signed the transaction, None if none did.

        The claimed hash must be the transaction's own. Any exception means that the payer's
        signing keys could not be read.
        """
        ...

    def execute_submission(
        self, payload: ExactCantonPayload, payer: str, signing_key: bytes, submission_id: str
    ) -> str:
        """Relay the signed transaction and return the updateId it committed under.

        Raises:
            SubmissionOutcomeUnknownError: The transaction may have been submitted.
            LedgerError: It was not, for a reason of the participant. Any other exception means
                that the ledger refused or rejected it.
        """
        ...

    def lookup_submission(
        self, *, payer: str, submission_id: str, prepared_tx_hash: str, begin_offset: int
    ) -> SubmissionLookup:
        """Find the outcome of a submission after begin_offset.

        Only the transaction with this hash may be reported as committed. Any exception means
        that nothing could be read, the same as "unknown".
        """
        ...
