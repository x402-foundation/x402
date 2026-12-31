"""Client of a participant's JSON Ledger API v2."""

from __future__ import annotations

import base64
import hashlib
import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any
from urllib.parse import quote, urlsplit

try:
    import httpx
except ImportError as e:
    raise ImportError("Canton mechanism requires: pip install x402[canton]") from e

from .constants import HASHING_SCHEME_VERSION_V2
from .errors import LedgerError, SubmissionOutcomeUnknownError, SubmissionRejectedError
from .signer import SubmissionLookup
from .types import ExactCantonPayload, InstrumentId
from .utils import from_ledger_decimal

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT_SECONDS = 10.0

_HOLDING_INTERFACE = "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding"

# The /execute answers that prove the transaction was not accepted, for what it is or for a
# reason of the participant. A conflict means that the command already was accepted, any other
# failure that it may have been.
_TRANSACTION_REFUSED = frozenset({400, 413, 422})
_REQUEST_REFUSED = frozenset({401, 403, 404, 429})
_CONFLICT = 409

# The refusals that an overloaded participant answers like a conflict.
_OVERLOADED = frozenset(
    {"HEAP_MEMORY_OVER_LIMIT", "PARTICIPANT_BACKPRESSURE", "THREADPOOL_OVERLOADED"}
)

# Completions are an endless stream: the participant answers once it has been idle this long.
_COMPLETIONS_PATH = "/v2/commands/completions?stream_idle_timeout_ms=500"
_COMPLETION_WAIT_SECONDS = 20.0
_COMPLETION_READ_PAUSE_SECONDS = 0.5

# gRPC status codes of a completion.
_OK = 0
_ALREADY_EXISTS = 6

_ERROR_TEXT_CHARS = 300

Token = str | Callable[[], str]


@dataclass(frozen=True)
class Holding:
    """An unlocked holding and its amount in atomic units."""

    contract_id: str
    amount: int


def request_json(
    client: httpx.Client, method: str, url: str, *, token: Token | None = None, body: Any = None
) -> Any:
    """Send a JSON request and return the parsed answer.

    Raises:
        LedgerError: The request was refused, failed or was not answered with JSON.
    """
    request = f"{method} {urlsplit(url).path}"
    bearer = token() if callable(token) else token
    headers = {"Authorization": f"Bearer {bearer}"} if bearer else {}
    try:
        response = client.request(method, url, headers=headers, json=body)
        if not response.is_success:
            text = response.text[:_ERROR_TEXT_CHARS]
            raise LedgerError(
                f"{request} returned HTTP {response.status_code}: {text}",
                response.status_code,
                _error_code(response),
            )
        return response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise LedgerError(f"{request} failed: {exc}") from exc


def _error_code(response: httpx.Response) -> str | None:
    try:
        code = _at(response.json(), "code")
    except ValueError:
        return None
    return code if isinstance(code, str) else None


class LedgerClient:
    """The ledger reads and submissions of the exact scheme, on one participant.

    Safe to use from several threads.
    """

    def __init__(
        self,
        participant_url: str,
        *,
        user_id: str,
        synchronizer_id: str,
        token: Token | None = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        client: httpx.Client | None = None,
    ):
        """Configure access to the participant; construction sends no request.

        Args:
            participant_url: Base URL of the JSON Ledger API.
            user_id: Ledger user that prepares, executes and reads completions.
            synchronizer_id: Synchronizer to prepare on and to read signing keys from.
            token: Bearer token, or a function that returns the current one.
            timeout_seconds: HTTP timeout.
            client: HTTP client to use as it is configured. Its owner closes it.
        """
        self._url = participant_url.rstrip("/")
        self._user_id = user_id
        self._synchronizer_id = synchronizer_id
        self._token = token
        self._client = client or httpx.Client(timeout=timeout_seconds)
        self._owns_client = client is None

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def read_holdings(self, party: str, instrument: InstrumentId) -> list[Holding]:
        """Return the party's unlocked holdings of an instrument.

        They are read through the token-standard interface, which Canton Coin and registry
        tokens both implement.
        """
        holding_filter = {
            "InterfaceFilter": {
                "value": {
                    "interfaceId": _HOLDING_INTERFACE,
                    "includeInterfaceView": True,
                    "includeCreatedEventBlob": False,
                }
            }
        }
        page: dict[str, Any] = {"eventFormat": _event_format(party, holding_filter)}
        holdings = []
        while True:
            answer = self._request("POST", "/v2/state/active-contracts-page", page)
            for entry in _as_list(_at(answer, "activeContracts")):
                event = _at(entry, "contractEntry", "JsActiveContract", "createdEvent")
                for view in _at(event, "interfaceViews") or ():
                    holding = _at(view, "viewValue")
                    if (
                        _at(holding, "owner") == party
                        and _at(holding, "instrumentId") == instrument.to_dict()
                        and _at(holding, "lock") is None
                    ):
                        amount = from_ledger_decimal(holding["amount"])
                        holdings.append(Holding(event["contractId"], amount))
            page["pageToken"] = _at(answer, "nextPageToken")
            if not page["pageToken"]:
                return holdings

    def prepare_submission(
        self, party: str, command: dict[str, Any], disclosed_contracts: list[dict[str, Any]]
    ) -> bytes:
        """Prepare an exercise for an external party to sign, without submitting it.

        Args:
            party: The party that will sign it.
            command: The ExerciseCommand.
            disclosed_contracts: The contracts it uses that the party cannot see.

        Returns:
            The serialized PreparedTransaction. The hash the participant sends with it is
            dropped, since a signer computes its own.
        """
        answer = self._request(
            "POST",
            "/v2/interactive-submission/prepare",
            {
                "userId": self._user_id,
                "commandId": f"x402-{uuid.uuid4()}",
                "actAs": [party],
                "synchronizerId": self._synchronizer_id,
                "commands": [{"ExerciseCommand": command}],
                "disclosedContracts": disclosed_contracts,
                "packageIdSelectionPreference": [],
                "verboseHashing": False,
            },
        )
        prepared = _at(answer, "preparedTransaction")
        if not isinstance(prepared, str) or not prepared:
            raise LedgerError("the participant returned no prepared transaction")
        return base64.b64decode(prepared)

    def read_signing_keys(self, party: str) -> list[bytes]:
        """Return the party's Ed25519 signing keys from the topology of the synchronizer.

        The participant need not host the party.
        """
        synchronizer = quote(self._synchronizer_id, safe="")
        try:
            answer = self._request(
                "GET", f"/v2/jose/jwks/synchronizer/{synchronizer}/party/{quote(party, safe='')}"
            )
        except LedgerError as exc:
            if exc.code == "PARTY_SIGNING_KEYS_NOT_FOUND":
                return []
            raise
        return [
            base64.urlsafe_b64decode(key["x"] + "==")
            for key in _as_list(_at(answer, "keys"))
            if _at(key, "kty") == "OKP" and _at(key, "crv") == "Ed25519"
        ]

    def execute_submission(
        self, payload: ExactCantonPayload, payer: str, signing_key: bytes, submission_id: str
    ) -> str:
        """Submit a signed transaction and return the updateId it commits under.

        Args:
            payload: The signed transaction.
            payer: The party that signed it.
            signing_key: The Ed25519 public key it signed with.
            submission_id: The id to find the completion by.

        Raises:
            SubmissionRejectedError: The ledger refused or rejected the transaction.
            SubmissionOutcomeUnknownError: It was or may have been submitted, and no outcome
                could be read.
            LedgerError: It was not submitted, for a reason of the participant.
        """
        begin_offset = self._ledger_end()
        signature = {
            "format": "SIGNATURE_FORMAT_CONCAT",
            "signature": payload.signature,
            "signingAlgorithmSpec": "SIGNING_ALGORITHM_SPEC_ED25519",
            "signedBy": _fingerprint(signing_key),
        }
        try:
            self._request(
                "POST",
                "/v2/interactive-submission/execute",
                {
                    "userId": self._user_id,
                    "preparedTransaction": base64.b64encode(payload.prepared_transaction).decode(),
                    "hashingSchemeVersion": HASHING_SCHEME_VERSION_V2,
                    "partySignatures": {
                        "signatures": [{"party": payer, "signatures": [signature]}]
                    },
                    "submissionId": submission_id,
                    "deduplicationPeriod": {"Empty": {}},
                },
            )
        except Exception as exc:
            status, code = (exc.status, exc.code) if isinstance(exc, LedgerError) else (None, None)
            if status in _TRANSACTION_REFUSED:
                raise SubmissionRejectedError(str(exc)) from exc
            if status in _REQUEST_REFUSED or code in _OVERLOADED:
                raise
            raise SubmissionOutcomeUnknownError(
                begin_offset, duplicate=status == _CONFLICT
            ) from exc

        deadline = time.monotonic() + _COMPLETION_WAIT_SECONDS
        while True:
            found = _outcome(self._read_completions(payer, begin_offset), submission_id)
            if found.status == "committed":
                return found.update_id
            if found.status == "rejected":
                raise SubmissionRejectedError(found.message)
            if found.status == "unknown" or time.monotonic() >= deadline:
                raise SubmissionOutcomeUnknownError(
                    begin_offset, duplicate=found.status == "unknown"
                )
            time.sleep(_COMPLETION_READ_PAUSE_SECONDS)

    def lookup_submission(
        self, *, payer: str, submission_id: str, prepared_tx_hash: str, begin_offset: int
    ) -> SubmissionLookup:
        """Find the outcome of a submission by its completion, else among the payer's updates.

        Raises:
            LedgerError: The updates could not be read.
        """
        completions = self._read_completions(payer, begin_offset)
        found = _outcome(completions, submission_id)
        if found.status in ("committed", "rejected"):
            return found
        update_id = self._find_update(payer, prepared_tx_hash, begin_offset)
        if update_id is not None:
            return SubmissionLookup("committed", update_id)
        if found.status == "absent" and self._follows(payer):
            return SubmissionLookup("absent", absent_until_ms=self._seen_until_ms(completions))
        return SubmissionLookup("unknown")

    def _read_completions(self, party: str, begin_offset: int) -> list[Any]:
        """Return the party's completions after an offset, none when they cannot be read.

        Never raises, since the transaction is already submitted.
        """
        try:
            return _as_list(
                self._request(
                    "POST",
                    _COMPLETIONS_PATH,
                    {
                        "userId": self._user_id,
                        "parties": [party],
                        "beginExclusive": begin_offset,
                    },
                )
            )
        except Exception as exc:
            logger.warning("Canton completions could not be read: %s", exc)
            return []

    def _seen_until_ms(self, completions: list[Any]) -> int:
        """Return the record time the participant had seen of the synchronizer when it answered.

        It comes as a checkpoint after the completions. 0 stands for none.
        """
        seen = 0
        for item in completions:
            checkpoint = _at(item, "completionResponse", "OffsetCheckpoint", "value")
            for time_seen in _at(checkpoint, "synchronizerTimes") or ():
                if _at(time_seen, "synchronizerId") == self._synchronizer_id:
                    moment = datetime.fromisoformat(time_seen["recordTime"].replace("Z", "+00:00"))
                    seen = int(moment.timestamp() * 1000)
        return seen

    def _find_update(self, party: str, prepared_tx_hash: str, begin_offset: int) -> str | None:
        """Return the updateId of the party's transaction with a signed hash after an offset."""
        end = self._ledger_end()
        if end <= begin_offset:
            return None
        any_template = {"WildcardFilter": {"value": {"includeCreatedEventBlob": False}}}
        answer = self._request(
            "POST",
            "/v2/updates",
            {
                "beginExclusive": begin_offset,
                "endInclusive": end,
                "updateFormat": {
                    "includeTransactions": {
                        "eventFormat": _event_format(party, any_template),
                        "transactionShape": "TRANSACTION_SHAPE_ACS_DELTA",
                    }
                },
            },
        )
        for item in _as_list(answer):
            transaction = _at(item, "update", "Transaction", "value")
            signed_hash = _at(transaction, "transactionHash")
            if signed_hash is None:
                # The name that older participants use.
                signed_hash = _at(transaction, "externalTransactionHash")
            if signed_hash == prepared_tx_hash:
                update_id: str = transaction["updateId"]
                return update_id
        return None

    def _follows(self, party: str) -> bool:
        """Whether the participant sees every transaction of a party.

        It has to host the party and to be connected to the synchronizer.
        """
        answer = self._request(
            "GET", f"/v2/state/connected-synchronizers?party={quote(party, safe='')}"
        )
        return any(
            _at(synchronizer, "synchronizerId") == self._synchronizer_id
            for synchronizer in _as_list(_at(answer, "connectedSynchronizers"))
        )

    def _ledger_end(self) -> int:
        offset = _at(self._request("GET", "/v2/state/ledger-end"), "offset")
        if not isinstance(offset, int):
            raise LedgerError("the participant returned no ledger end")
        return offset

    def _request(self, method: str, path: str, body: Any = None) -> Any:
        return request_json(self._client, method, self._url + path, token=self._token, body=body)


def _fingerprint(key: bytes) -> str:
    """The id of a public key in Canton: a multihash over a purpose, 12 for keys, and the key."""
    return "1220" + hashlib.sha256(bytes([0, 0, 0, 12]) + key).hexdigest()


def _outcome(completions: list[Any], submission_id: str) -> SubmissionLookup:
    """Read the outcome of a submission from its completion, "absent" without one.

    "unknown" stands for a completion that does not tell it: the command was a duplicate of one
    accepted before.
    """
    for item in completions:
        completion = _at(item, "completionResponse", "Completion", "value")
        if _at(completion, "submissionId") != submission_id:
            continue
        update_id = _at(completion, "updateId")
        # proto3 JSON leaves out a zero code.
        code = _at(completion, "status", "code") or _OK
        if code == _OK and update_id:
            return SubmissionLookup("committed", update_id)
        if code in (_OK, _ALREADY_EXISTS) or not isinstance(code, int):
            return SubmissionLookup("unknown")
        message = _at(completion, "status", "message") or f"status {code}"
        return SubmissionLookup("rejected", message=message)
    return SubmissionLookup("absent")


def _event_format(party: str, identifier_filter: dict[str, Any]) -> dict[str, Any]:
    return {
        "filtersByParty": {party: {"cumulative": [{"identifierFilter": identifier_filter}]}},
        "verbose": False,
    }


def _at(value: Any, *path: str) -> Any:
    """Return the value at a path of JSON object keys, None where the path breaks off."""
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def _as_list(value: Any) -> list[Any]:
    if not isinstance(value, list):
        raise LedgerError("the participant answered without the expected list")
    return value
