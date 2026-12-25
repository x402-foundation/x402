"""The JSON Ledger API client against a scripted participant."""

import base64
import json
from types import SimpleNamespace

import httpx
import pytest

from x402.mechanisms.canton import ledger as module
from x402.mechanisms.canton.errors import (
    LedgerError,
    SubmissionOutcomeUnknownError,
    SubmissionRejectedError,
)
from x402.mechanisms.canton.ledger import Holding, LedgerClient
from x402.mechanisms.canton.signer import SubmissionLookup

from .helpers import CANTON_COIN, KEY, PAYER_KEY, STRANGER, SYNCHRONIZER

ALICE = "alice::1220ab"
END = "/v2/state/ledger-end"
HOLDINGS = "/v2/state/active-contracts-page"
PREPARE = "/v2/interactive-submission/prepare"
EXECUTE = "/v2/interactive-submission/execute"
COMPLETIONS = "/v2/commands/completions"
UPDATES = "/v2/updates"
CONNECTED = "/v2/state/connected-synchronizers"
KEYS = f"/v2/jose/jwks/synchronizer/{SYNCHRONIZER}/party/{ALICE}".replace("::", "%3A%3A")
SUBMISSION = "x402-settle-ab"
HASH = "ab" * 32
UPDATE_ID = "1220" + "cd" * 32


class Participant:
    """Answers each path with the next of its scripted answers, and repeats the last one.

    An int is answered as that HTTP status, a pair as a status with an error code, and an
    exception is raised.
    """

    def __init__(self):
        self.answers = {END: [{"offset": 41}]}
        self.requests: list[httpx.Request] = []

    def script(self, path, *answers):
        self.answers[path] = list(answers)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.raw_path.decode().partition("?")[0]
        answers = self.answers[path]
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            return httpx.Response(answer, text="refused")
        if isinstance(answer, tuple):
            return httpx.Response(answer[0], json={"code": answer[1]})
        return httpx.Response(200, json=answer)

    def bodies(self, path):
        return [json.loads(r.content) for r in self.requests if r.url.path == path]


@pytest.fixture
def participant(monkeypatch):
    clock = SimpleNamespace(now=0.0)
    clock.monotonic = lambda: clock.now
    clock.sleep = lambda seconds: setattr(clock, "now", clock.now + seconds)
    monkeypatch.setattr(module, "time", clock)
    return Participant()


@pytest.fixture
def ledger(participant):
    return LedgerClient(
        "https://participant.test/",
        user_id="user",
        synchronizer_id=SYNCHRONIZER,
        token="secret",
        client=httpx.Client(transport=httpx.MockTransport(participant)),
    )


def completion(submission_id=SUBMISSION, update_id="", **status):
    value = {"submissionId": submission_id, "updateId": update_id, "status": status}
    return {"completionResponse": {"Completion": {"value": value}}}


def checkpoint(**times):
    """A checkpoint with the record time seen of each synchronizer."""
    seen = [{"synchronizerId": id, "recordTime": time} for id, time in times.items()]
    value = {"offset": 42, "synchronizerTimes": seen}
    return {"completionResponse": {"OffsetCheckpoint": {"value": value}}}


CHECKPOINT = checkpoint()


def holding(contract_id, amount="1.0000000000", owner=ALICE, id="Amulet", lock=None):
    instrument = {"admin": CANTON_COIN.instrument.admin, "id": id}
    view = {"owner": owner, "instrumentId": instrument, "amount": amount, "lock": lock}
    event = {"contractId": contract_id, "interfaceViews": [{"viewValue": view}]}
    return {"contractEntry": {"JsActiveContract": {"createdEvent": event}}}


def test_reads_unlocked_holdings_of_the_instrument(ledger, participant):
    contracts = [
        holding("00aa", "0.5000000000"),
        holding("00bb", lock={"holders": [ALICE]}),
        holding("00cc", owner=STRANGER),
        holding("00dd", id="Other"),
        {"contractEntry": {"JsIncompleteUnassigned": {}}},
    ]
    participant.script(HOLDINGS, {"activeContracts": contracts})
    assert ledger.read_holdings(ALICE, CANTON_COIN.instrument) == [Holding("00aa", 5_000_000_000)]
    [body] = participant.bodies(HOLDINGS)
    [entry] = body["eventFormat"]["filtersByParty"][ALICE]["cumulative"]
    assert entry["identifierFilter"]["InterfaceFilter"]["value"]["interfaceId"] == (
        "#splice-api-token-holding-v1:Splice.Api.Token.HoldingV1:Holding"
    )


def test_reads_every_page_of_the_holdings(ledger, participant):
    participant.script(
        HOLDINGS,
        {"activeContracts": [holding("00aa")], "nextPageToken": "second"},
        {"activeContracts": [], "nextPageToken": "third"},
        {"activeContracts": [holding("00bb")], "nextPageToken": ""},
    )
    holdings = ledger.read_holdings(ALICE, CANTON_COIN.instrument)
    assert [held.contract_id for held in holdings] == ["00aa", "00bb"]
    bodies = participant.bodies(HOLDINGS)
    assert [body.get("pageToken") for body in bodies] == [None, "second", "third"]
    assert bodies[0]["eventFormat"] == bodies[1]["eventFormat"] == bodies[2]["eventFormat"]


def test_prepares_without_submitting(ledger, participant):
    participant.script(PREPARE, {"preparedTransaction": "YQ==", "preparedTransactionHash": "x"})
    disclosed = [{"contractId": "00aa"}]
    assert ledger.prepare_submission(ALICE, {"choice": "Choice"}, disclosed) == b"a"
    [body] = participant.bodies(PREPARE)
    assert body.pop("commandId").startswith("x402-")
    assert body == {
        "userId": "user",
        "actAs": [ALICE],
        "synchronizerId": SYNCHRONIZER,
        "commands": [{"ExerciseCommand": {"choice": "Choice"}}],
        "disclosedContracts": disclosed,
        "packageIdSelectionPreference": [],
        "verboseHashing": False,
    }


def test_reads_ed25519_keys(ledger, participant):
    ed25519 = {"kty": "OKP", "crv": "Ed25519", "x": "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"}
    participant.script(KEYS, {"keys": [{"kty": "EC", "crv": "P-256", "x": "AA"}, ed25519]})
    assert ledger.read_signing_keys(ALICE) == [bytes(KEY.verify_key)]


def test_a_party_may_have_no_keys(ledger, participant):
    participant.script(KEYS, (404, "PARTY_SIGNING_KEYS_NOT_FOUND"))
    assert ledger.read_signing_keys(ALICE) == []


@pytest.mark.parametrize(
    "path, answer, read",
    [
        (END, {}, lambda ledger: execute(ledger)),
        (HOLDINGS, {}, lambda ledger: ledger.read_holdings(ALICE, CANTON_COIN.instrument)),
        (KEYS, {}, lambda ledger: ledger.read_signing_keys(ALICE)),
        (KEYS, 404, lambda ledger: ledger.read_signing_keys(ALICE)),
        (PREPARE, {}, lambda ledger: ledger.prepare_submission(ALICE, {}, [])),
        (PREPARE, [], lambda ledger: ledger.prepare_submission(ALICE, {}, [])),
        (PREPARE, 400, lambda ledger: ledger.prepare_submission(ALICE, {}, [])),
        (PREPARE, httpx.ReadTimeout(""), lambda ledger: ledger.prepare_submission(ALICE, {}, [])),
    ],
)
def test_unusable_answers_are_ledger_errors(ledger, participant, path, answer, read):
    participant.script(path, answer)
    with pytest.raises(LedgerError) as error:
        read(ledger)
    assert error.value.status == (answer if isinstance(answer, int) else None)


def test_answers_that_are_not_json_are_ledger_errors():
    transport = httpx.MockTransport(lambda request: httpx.Response(200, text="<html>"))
    client = LedgerClient(
        "https://participant.test",
        user_id="user",
        synchronizer_id=SYNCHRONIZER,
        client=httpx.Client(transport=transport),
    )
    with pytest.raises(LedgerError, match="POST /v2/state/active-contracts-page failed"):
        client.read_holdings(ALICE, CANTON_COIN.instrument)


@pytest.mark.parametrize(
    "token, header", [("secret", "Bearer secret"), (lambda: "fresh", "Bearer fresh"), (None, None)]
)
def test_sends_the_bearer_token(participant, token, header):
    ledger = LedgerClient(
        "https://participant.test",
        user_id="user",
        synchronizer_id=SYNCHRONIZER,
        token=token,
        client=httpx.Client(transport=httpx.MockTransport(participant)),
    )
    participant.script(PREPARE, {"preparedTransaction": "YQ=="})
    ledger.prepare_submission(ALICE, {}, [])
    assert participant.requests[0].headers.get("Authorization") == header


def test_closes_only_its_own_http_client():
    options = {"user_id": "user", "synchronizer_id": SYNCHRONIZER}
    with httpx.Client() as shared:
        LedgerClient("https://participant.test", client=shared, **options).close()
        assert not shared.is_closed
    own = LedgerClient("https://participant.test", **options)
    own.close()
    assert own._client.is_closed


def execute(ledger):
    return ledger.execute_submission(CANTON_COIN.signed(), CANTON_COIN.payer, PAYER_KEY, SUBMISSION)


def test_executes_and_waits_for_the_commit(ledger, participant):
    participant.script(EXECUTE, {})
    participant.script(
        COMPLETIONS,
        500,
        [CHECKPOINT],
        [completion("other", "1220ff"), completion(update_id=UPDATE_ID)],
    )
    assert execute(ledger) == UPDATE_ID
    [body] = participant.bodies(EXECUTE)
    signature = {
        "format": "SIGNATURE_FORMAT_CONCAT",
        "signature": CANTON_COIN.signed().signature,
        "signingAlgorithmSpec": "SIGNING_ALGORITHM_SPEC_ED25519",
        "signedBy": CANTON_COIN.payer.partition("::")[2],
    }
    assert body == {
        "userId": "user",
        "preparedTransaction": base64.b64encode(CANTON_COIN.data).decode(),
        "hashingSchemeVersion": "HASHING_SCHEME_VERSION_V2",
        "partySignatures": {
            "signatures": [{"party": CANTON_COIN.payer, "signatures": [signature]}]
        },
        "submissionId": SUBMISSION,
        "deduplicationPeriod": {"Empty": {}},
    }
    assert participant.bodies(COMPLETIONS)[0] == {
        "userId": "user",
        "parties": [CANTON_COIN.payer],
        "beginExclusive": 41,
    }


@pytest.mark.parametrize("status", [400, 413, 422])
def test_a_refused_transaction_failed(ledger, participant, status):
    participant.script(EXECUTE, status)
    with pytest.raises(SubmissionRejectedError, match=f"HTTP {status}"):
        execute(ledger)


@pytest.mark.parametrize("status", [401, 403, 404, 429])
def test_a_refused_request_submits_nothing(ledger, participant, status):
    participant.script(EXECUTE, status)
    with pytest.raises(LedgerError) as error:
        execute(ledger)
    assert error.value.status == status


@pytest.mark.parametrize(
    "code", ["PARTICIPANT_BACKPRESSURE", "HEAP_MEMORY_OVER_LIMIT", "THREADPOOL_OVERLOADED"]
)
def test_an_overloaded_participant_submits_nothing(ledger, participant, code):
    participant.script(EXECUTE, (409, code))
    with pytest.raises(LedgerError) as error:
        execute(ledger)
    assert (error.value.status, error.value.code) == (409, code)


def test_nothing_is_submitted_without_a_ledger_end(ledger, participant):
    participant.script(END, 503)
    with pytest.raises(LedgerError):
        execute(ledger)
    assert not participant.bodies(EXECUTE)


@pytest.mark.parametrize(
    "answer, duplicate",
    [
        (409, True),
        ((409, "DUPLICATE_COMMAND"), True),
        ((409, "SUBMISSION_ALREADY_IN_FLIGHT"), True),
        (500, False),
        (504, False),
        (httpx.ReadTimeout("timed out"), False),
    ],
)
def test_a_submission_may_have_been_accepted(ledger, participant, answer, duplicate):
    participant.script(EXECUTE, answer)
    with pytest.raises(SubmissionOutcomeUnknownError) as unknown:
        execute(ledger)
    assert (unknown.value.begin_offset, unknown.value.duplicate) == (41, duplicate)


def test_a_rejected_completion_failed(ledger, participant):
    participant.script(EXECUTE, {})
    participant.script(COMPLETIONS, [completion(code=9, message="inputs are spent")])
    with pytest.raises(SubmissionRejectedError, match="inputs are spent"):
        execute(ledger)


@pytest.mark.parametrize(
    "found, duplicate",
    [
        ([completion(code=6)], True),
        ([completion()], True),
        ([completion(code="OK", update_id=UPDATE_ID)], True),
        ([], False),
        ({}, False),
    ],
    ids=["already accepted", "no update id", "unreadable code", "none", "no list"],
)
def test_a_completion_may_not_tell_the_outcome(ledger, participant, found, duplicate):
    participant.script(EXECUTE, {})
    participant.script(COMPLETIONS, found)
    with pytest.raises(SubmissionOutcomeUnknownError) as unknown:
        execute(ledger)
    assert unknown.value.duplicate is duplicate


def lookup(ledger, begin_offset=40):
    return ledger.lookup_submission(
        payer=ALICE, submission_id=SUBMISSION, prepared_tx_hash=HASH, begin_offset=begin_offset
    )


def transaction(update_id=UPDATE_ID, **hashes):
    value = {"commandId": "command", "updateId": update_id, **hashes}
    return {"update": {"Transaction": {"value": value}}}


def connected(*synchronizers):
    return {"connectedSynchronizers": [{"synchronizerId": id} for id in synchronizers]}


OURS = transaction(transactionHash=HASH, externalTransactionHash=HASH)
OURS_ON_AN_OLDER_PARTICIPANT = transaction(externalTransactionHash=HASH)
OTHER = transaction("1220ff", transactionHash="ff" * 32, externalTransactionHash="ff" * 32)
UNSIGNED = transaction("1220ee")
HOSTED = connected("other::1220", SYNCHRONIZER)


@pytest.mark.parametrize(
    "completions, updates, synchronizers, status",
    [
        ([completion(update_id=UPDATE_ID)], 500, 500, "committed"),
        ([completion(code=9)], 500, 500, "rejected"),
        ([], [CHECKPOINT, OTHER, UNSIGNED, OURS], 500, "committed"),
        ([], [OURS_ON_AN_OLDER_PARTICIPANT], 500, "committed"),
        ([completion(code=6)], [OURS], 500, "committed"),
        ([], [OTHER, UNSIGNED], HOSTED, "absent"),
        (500, [], HOSTED, "absent"),
        ([], [], connected(), "unknown"),
        ([], [], connected("other::1220"), "unknown"),
        ([completion(code=6)], [], HOSTED, "unknown"),
    ],
)
def test_looks_a_submission_up(ledger, participant, completions, updates, synchronizers, status):
    participant.script(COMPLETIONS, completions)
    participant.script(UPDATES, updates)
    participant.script(CONNECTED, synchronizers)
    found = lookup(ledger)
    assert found.status == status
    assert found.update_id == (UPDATE_ID if status == "committed" else "")


@pytest.mark.parametrize(
    "updates, synchronizers", [(500, HOSTED), ({}, HOSTED), ([], 500), ([], {})]
)
def test_a_lookup_needs_the_updates(ledger, participant, updates, synchronizers):
    participant.script(COMPLETIONS, [])
    participant.script(UPDATES, updates)
    participant.script(CONNECTED, synchronizers)
    with pytest.raises(LedgerError):
        lookup(ledger)


@pytest.mark.parametrize(
    "completions, seen_ms",
    [
        ([checkpoint(**{SYNCHRONIZER: "2026-07-28T12:00:00Z"})], 1785240000000),
        ([checkpoint(**{SYNCHRONIZER: "2026-07-28T12:00:00.251999Z"})], 1785240000251),
        (
            [
                checkpoint(**{SYNCHRONIZER: "2026-07-28T12:00:00Z"}),
                completion("another submission"),
                checkpoint(
                    **{SYNCHRONIZER: "2026-07-28T12:00:05Z", "other::1220": "2026-07-28T13:00:00Z"}
                ),
            ],
            1785240005000,
        ),
        ([checkpoint(**{"other::1220": "2026-07-28T12:00:00Z"})], 0),
        ([CHECKPOINT], 0),
        ([], 0),
        (500, 0),
    ],
)
def test_absence_reaches_as_far_as_the_participant_has_seen(
    ledger, participant, completions, seen_ms
):
    participant.script(COMPLETIONS, completions)
    participant.script(UPDATES, [])
    participant.script(CONNECTED, HOSTED)
    assert lookup(ledger) == SubmissionLookup("absent", absent_until_ms=seen_ms)


def test_reads_updates_up_to_the_ledger_end(ledger, participant):
    participant.script(COMPLETIONS, [])
    participant.script(UPDATES, [])
    participant.script(CONNECTED, HOSTED)
    assert lookup(ledger, begin_offset=41) == SubmissionLookup("absent")
    assert not participant.bodies(UPDATES)
    lookup(ledger, begin_offset=40)
    [body] = participant.bodies(UPDATES)
    assert (body["beginExclusive"], body["endInclusive"]) == (40, 41)
    assert participant.requests[-1].url.params["party"] == ALICE
