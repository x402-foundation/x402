"""Errors of the Canton exact scheme."""

from __future__ import annotations

from .constants import ERR_MALFORMED_PAYLOAD

# A detail may quote the payload, which an answer should not repeat at length.
_MAX_DETAIL_CHARS = 500


class PaymentRejectedError(ValueError):
    """A payment that breaks a rule of the scheme.

    Attributes:
        reason: The reason code a facilitator answers with.
        detail: What the rule found.
        payer: The payer, once the payload names it.
    """

    def __init__(self, reason: str, detail: str):
        detail = detail[:_MAX_DETAIL_CHARS]
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail
        self.payer: str | None = None


class MalformedPayloadError(PaymentRejectedError):
    """A payload that is not one well-formed, unambiguous transfer."""

    def __init__(self, detail: str):
        super().__init__(ERR_MALFORMED_PAYLOAD, detail)


class LedgerError(Exception):
    """A request that a participant or Scan refused or did not answer usably.

    Attributes:
        status: The HTTP status of a refusal, None for any other failure.
        code: The id of the error that a participant refused with, if it named one.
    """

    def __init__(self, message: str, status: int | None = None, code: str | None = None):
        super().__init__(message)
        self.status = status
        self.code = code


class SubmissionRejectedError(Exception):
    """The ledger refused or rejected the transaction itself, which did not commit."""


class SubmissionOutcomeUnknownError(Exception):
    """The transaction was relayed and may still commit, but its outcome could not be read.

    Attributes:
        begin_offset: Ledger end read before submitting; the outcome lies after it.
        duplicate: The participant had already accepted the command or gave no readable
            verdict, so the transaction may have committed before begin_offset.
    """

    def __init__(self, begin_offset: int, *, duplicate: bool = False):
        super().__init__("the outcome of the submission could not be read")
        self.begin_offset = begin_offset
        self.duplicate = duplicate
