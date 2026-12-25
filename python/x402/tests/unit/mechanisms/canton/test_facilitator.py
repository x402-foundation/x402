"""Verify and settle signed MainNet transfers against a controlled ledger."""

import json
import threading
from dataclasses import replace

import pytest

from x402 import x402FacilitatorSync
from x402.mechanisms.canton import constants as c
from x402.mechanisms.canton.errors import (
    LedgerError,
    SubmissionOutcomeUnknownError,
    SubmissionRejectedError,
)
from x402.mechanisms.canton.exact import ExactCantonFacilitatorScheme
from x402.mechanisms.canton.exact import facilitator as module
from x402.mechanisms.canton.prepared.transaction import PreparedTransaction
from x402.mechanisms.canton.signer import SubmissionLookup
from x402.mechanisms.canton.signers import FacilitatorLedgerSigner
from x402.pending_settlement_store import InMemoryPendingSettlementStore

from .helpers import (
    CANTON_COIN,
    FACILITATOR,
    KEY,
    NETWORK,
    PROVIDER,
    REGISTRY_TOKEN,
    STRANGER,
    SYNCHRONIZER,
)

HASH = CANTON_COIN.signed().prepared_tx_hash
UPDATE_ID = "1220" + "cd" * 32


class Ledger:
    """A participant whose answers the test sets. An exception is raised instead of returned."""

    def __init__(self):
        self.keys = [bytes(KEY.verify_key)]
        self.on_read_keys = lambda: None
        self.outcome = UPDATE_ID
        self.lookup = SubmissionLookup("unknown")
        self.submissions = []
        self.lookups = []

    def read_signing_keys(self, party):
        self.on_read_keys()
        return self._answer(self.keys)

    def execute_submission(self, payload, payer, signing_key, submission_id):
        self.submissions.append((payload.prepared_transaction, payer, signing_key, submission_id))
        return self._answer(self.outcome)

    def lookup_submission(self, **submission):
        self.lookups.append(submission)
        return self._answer(self.lookup)

    @staticmethod
    def _answer(value):
        if isinstance(value, Exception):
            raise value
        return value


@pytest.fixture
def ledger():
    return Ledger()


@pytest.fixture
def clock(monkeypatch):
    """The facilitator's clock, a second after the Canton Coin transfer was prepared."""

    class Clock:
        now_ms = CANTON_COIN.now_ms

    monkeypatch.setattr(module, "_now_ms", lambda: Clock.now_ms)
    return Clock


@pytest.fixture
def scheme(ledger, clock):
    def build(**config):
        signer = FacilitatorLedgerSigner([FACILITATOR, PROVIDER], ledger)
        return ExactCantonFacilitatorScheme(signer, [NETWORK], **config)

    return build


def rejection(scheme, payload, requirements=None):
    response = scheme.verify(payload, requirements or payload.accepted)
    assert not response.is_valid
    return response.invalid_reason, response.payer


def test_supported_kinds(scheme):
    facilitator = x402FacilitatorSync()
    facilitator.register([NETWORK], scheme(synchronizer_id=SYNCHRONIZER))
    supported = facilitator.get_supported()
    assert supported.kinds[0].extra == {"feePayer": FACILITATOR, "synchronizerId": SYNCHRONIZER}
    assert supported.signers == {"canton:*": [FACILITATOR, PROVIDER]}


def test_extra_holds_what_is_configured(ledger):
    relay = ExactCantonFacilitatorScheme(FacilitatorLedgerSigner([], ledger), [NETWORK])
    assert relay.get_extra(NETWORK) is None


@pytest.mark.parametrize("networks", [[], NETWORK])
def test_networks_must_be_listed(ledger, networks):
    with pytest.raises(ValueError, match="networks"):
        ExactCantonFacilitatorScheme(FacilitatorLedgerSigner([], ledger), networks)


def test_verifies_canton_coin(scheme):
    payload = CANTON_COIN.payload()
    response = scheme(synchronizer_id=SYNCHRONIZER).verify(payload, payload.accepted)
    assert response.is_valid and response.payer == CANTON_COIN.payer


def test_verifies_tokens_of_trusted_registries_only(scheme, clock):
    clock.now_ms = REGISTRY_TOKEN.now_ms
    payload = REGISTRY_TOKEN.payload()
    trusted = {REGISTRY_TOKEN.instrument.admin: REGISTRY_TOKEN.trusted_parties}
    assert scheme(registry_trusted_parties=trusted).verify(payload, payload.accepted).is_valid
    assert rejection(scheme(), payload) == (c.ERR_MALFORMED_PAYLOAD, REGISTRY_TOKEN.payer)


@pytest.mark.parametrize("side", ["accepted", "required"])
def test_scheme_and_network_must_match(scheme, side):
    for changes, reason in [
        ({"scheme": "upto"}, c.ERR_UNSUPPORTED_SCHEME),
        ({"network": "canton:testnet"}, c.ERR_INVALID_NETWORK),
    ]:
        changed, terms = CANTON_COIN.requirements(**changes), CANTON_COIN.requirements()
        accepted, required = (changed, terms) if side == "accepted" else (terms, changed)
        assert rejection(scheme(), CANTON_COIN.payload(accepted), required) == (reason, None)


def test_refuses_a_network_it_does_not_settle_on(scheme):
    terms = CANTON_COIN.requirements(network="canton:testnet")
    assert rejection(scheme(), CANTON_COIN.payload(terms)) == (c.ERR_INVALID_NETWORK, None)


@pytest.mark.parametrize(
    "changes, reason",
    [
        ({"preparedTransaction": None}, c.ERR_MISSING_PROOF),
        ({"preparedTransaction": "YQ=="}, c.ERR_MALFORMED_PAYLOAD),
        ({"preparedTransaction": "H4sIAAAAAAAA/wMAAAAAAAAAAAA="}, c.ERR_MALFORMED_PAYLOAD),
        ({"signature": "YQ"}, c.ERR_MALFORMED_PAYLOAD),
    ],
)
def test_refuses_an_unreadable_payload(scheme, changes, reason):
    assert rejection(scheme(), CANTON_COIN.payload(**changes)) == (reason, None)


@pytest.mark.parametrize(
    "extra, changes, reason",
    [
        ({"feePayer": None}, {}, c.ERR_FEE_PAYER_MISMATCH),
        ({"feePayer": STRANGER}, {}, c.ERR_FEE_PAYER_MISMATCH),
        ({"feePayer": [FACILITATOR]}, {}, c.ERR_FEE_PAYER_MISMATCH),
        ({"assetTransferMethod": None}, {}, c.ERR_MALFORMED_PAYLOAD),
        ({"instrumentId": None}, {}, c.ERR_INSTRUMENT_ID_MISMATCH),
        ({"instrumentId": {"admin": STRANGER, "id": "Amulet"}}, {}, c.ERR_INSTRUMENT_ID_MISMATCH),
        ({"synchronizerId": "other::1220"}, {}, c.ERR_MALFORMED_PAYLOAD),
        ({"memo": "order-1"}, {}, c.ERR_MEMO_MISMATCH),
        ({}, {"amount": "0.01"}, c.ERR_AMOUNT_MISMATCH),
        ({}, {"amount": "1"}, c.ERR_AMOUNT_MISMATCH),
        ({}, {"pay_to": STRANGER}, c.ERR_MERCHANT_MISMATCH),
    ],
)
def test_the_transfer_must_meet_the_requirements(scheme, extra, changes, reason):
    payload = CANTON_COIN.payload(CANTON_COIN.requirements(extra, **changes))
    assert rejection(scheme(), payload) == (reason, CANTON_COIN.payer)


def test_optional_requirements(scheme):
    terms = CANTON_COIN.requirements({"synchronizerId": None, "memo": ["not text"]})
    assert scheme().verify(CANTON_COIN.payload(terms), terms).is_valid


def test_the_configured_synchronizer_is_authoritative(scheme):
    relay = scheme(synchronizer_id="other::1220")
    assert rejection(relay, CANTON_COIN.payload())[0] == c.ERR_MALFORMED_PAYLOAD


def test_refuses_to_pay_from_its_own_parties(ledger, clock):
    signer = FacilitatorLedgerSigner([FACILITATOR, CANTON_COIN.payer], ledger)
    relay = ExactCantonFacilitatorScheme(signer, [NETWORK])
    assert rejection(relay, CANTON_COIN.payload())[0] == c.ERR_SELF_PAYMENT


@pytest.mark.parametrize(
    "policy, allowlist, served",
    [
        ("open", (), True),
        ("provider", (), True),
        ("allowlist", (), False),
        ("allowlist", (CANTON_COIN.merchant,), True),
        ("provider-or-allowlist", (), True),
        ("unknown", (CANTON_COIN.merchant,), False),
    ],
)
def test_merchant_policies(scheme, policy, allowlist, served):
    payload = CANTON_COIN.payload()
    relay = scheme(merchant_policy=policy, merchant_allowlist=allowlist)
    response = relay.verify(payload, payload.accepted)
    assert response.is_valid is served
    assert served or response.invalid_reason == c.ERR_MERCHANT_NOT_REGISTERED


@pytest.mark.parametrize("policy, served", [("provider", False), ("provider-or-allowlist", True)])
def test_a_preapproval_provided_by_others(ledger, clock, policy, served):
    relay = ExactCantonFacilitatorScheme(
        FacilitatorLedgerSigner([FACILITATOR], ledger),
        [NETWORK],
        merchant_policy=policy,
        merchant_allowlist=[CANTON_COIN.merchant],
    )
    payload = CANTON_COIN.payload()
    assert relay.verify(payload, payload.accepted).is_valid is served


def test_registry_tokens_name_no_provider(scheme, clock):
    clock.now_ms = REGISTRY_TOKEN.now_ms
    relay = scheme(
        merchant_policy="provider",
        registry_trusted_parties={REGISTRY_TOKEN.instrument.admin: REGISTRY_TOKEN.trusted_parties},
    )
    assert rejection(relay, REGISTRY_TOKEN.payload())[0] == c.ERR_MERCHANT_NOT_REGISTERED


def test_execute_before_bounds(scheme, clock):
    payload = CANTON_COIN.payload()
    execute_before_ms = 1785242258497
    assert rejection(scheme(max_execute_before_seconds=60), payload)[0] == (
        c.ERR_EXECUTE_BEFORE_TOO_FAR
    )
    assert scheme(max_execute_before_seconds=600).verify(payload, payload.accepted).is_valid
    clock.now_ms = execute_before_ms - 5000
    assert rejection(scheme(), payload)[0] == c.ERR_EXPIRED
    clock.now_ms -= 1
    assert scheme().verify(payload, payload.accepted).is_valid


def test_any_key_of_the_payer_may_sign(scheme, ledger):
    payload = CANTON_COIN.payload()
    der = bytes.fromhex("302a300506032b6570032100") + bytes(KEY.verify_key)
    ledger.keys = [b"\0" * 32, b"not a key", der]
    assert scheme().verify(payload, payload.accepted).is_valid


@pytest.mark.parametrize("keys", [[], [b"\1" * 32]])
def test_the_payer_must_have_signed(scheme, ledger, keys):
    ledger.keys = keys
    assert rejection(scheme(), CANTON_COIN.payload())[0] == c.ERR_SIGNATURE_INVALID


@pytest.mark.parametrize("changes", [{"preparedTxHash": "ab" * 32}, {"signature": "YQ=="}])
def test_the_signature_and_the_hash_must_be_of_the_transaction(scheme, changes):
    assert rejection(scheme(), CANTON_COIN.payload(**changes))[0] == c.ERR_SIGNATURE_INVALID


def test_unreadable_keys_say_nothing_about_the_payment(scheme, ledger, caplog):
    ledger.keys = LedgerError("down at 10.0.0.1")
    payload = CANTON_COIN.payload()
    response = scheme().verify(payload, payload.accepted)
    assert response.invalid_reason == c.ERR_UNEXPECTED_LEDGER_ERROR
    assert "10.0.0.1" not in response.invalid_message
    assert "10.0.0.1" in caplog.text
    other = CANTON_COIN.payload(CANTON_COIN.requirements(amount="1"))
    assert rejection(scheme(), other)[0] == c.ERR_AMOUNT_MISMATCH


def test_a_rejection_does_not_repeat_the_payment_at_length(scheme):
    terms = CANTON_COIN.requirements(amount="x" * 5000)
    response = scheme().verify(CANTON_COIN.payload(terms), terms)
    assert response.invalid_reason == c.ERR_AMOUNT_MISMATCH
    assert len(response.invalid_message) == 500


def settle(scheme, **changes):
    payload = CANTON_COIN.payload(**changes)
    return scheme.settle(payload, payload.accepted)


def test_settles_with_the_update_id(scheme, ledger):
    response = settle(scheme())
    assert (response.success, response.transaction) == (True, UPDATE_ID)
    assert (response.payer, response.network) == (CANTON_COIN.payer, NETWORK)
    assert ledger.submissions == [
        (CANTON_COIN.data, CANTON_COIN.payer, bytes(KEY.verify_key), f"x402-settle-{HASH}"),
    ]


def test_settle_verifies_first(scheme, ledger):
    response = settle(scheme(), signature="YQ==")
    assert (response.success, response.transaction) == (False, "")
    assert (response.error_reason, response.payer) == (c.ERR_SIGNATURE_INVALID, CANTON_COIN.payer)
    assert not ledger.submissions


@pytest.mark.parametrize(
    "error, reason",
    [
        (SubmissionRejectedError("inputs are spent"), c.ERR_EXECUTE_FAILED),
        (RuntimeError("no connection"), c.ERR_EXECUTE_FAILED),
        (LedgerError("timed out"), c.ERR_UNEXPECTED_LEDGER_ERROR),
    ],
)
def test_a_refused_relay_fails(scheme, ledger, caplog, error, reason):
    ledger.outcome = error
    response = settle(scheme())
    assert (response.error_reason, response.transaction) == (reason, "")
    assert str(error) not in response.error_message
    assert str(error) in caplog.text


def assert_pending(response):
    assert not response.success
    assert (response.error_reason, response.transaction) == (c.ERR_SETTLEMENT_PENDING, HASH)
    assert response.payer == CANTON_COIN.payer


@pytest.fixture
def pending(scheme, ledger):
    """A scheme that relayed the payment without learning the outcome."""
    ledger.outcome = SubmissionOutcomeUnknownError(41)
    relay = scheme()
    assert_pending(settle(relay))
    return relay


@pytest.mark.parametrize("claimed", [HASH, f"1220{HASH}"])
def test_a_retry_looks_for_the_outcome(pending, ledger, claimed):
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    response = settle(pending, preparedTxHash=claimed)
    assert (response.success, response.transaction) == (True, UPDATE_ID)
    assert len(ledger.submissions) == 1
    assert ledger.lookups == [
        {
            "payer": CANTON_COIN.payer,
            "submission_id": f"x402-settle-{HASH}",
            "prepared_tx_hash": HASH,
            "begin_offset": 41,
        }
    ]


def test_a_commit_is_answered_once(pending, ledger):
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    assert settle(pending).success
    ledger.outcome = SubmissionOutcomeUnknownError(43, duplicate=True)
    ledger.lookup = SubmissionLookup("absent")
    for _ in range(3):
        assert_pending(settle(pending))
    assert len(ledger.submissions) == 2


def test_a_rejected_relay_is_final(pending, ledger, caplog):
    ledger.lookup = SubmissionLookup("rejected", message="contract 00aa is not active")
    response = settle(pending)
    assert (response.error_reason, response.transaction) == (c.ERR_EXECUTE_FAILED, "")
    assert "00aa" not in response.error_message
    assert "00aa" in caplog.text


@pytest.mark.parametrize("found", [SubmissionLookup("unknown"), LedgerError("down")])
def test_an_unknown_outcome_stays_pending(pending, ledger, clock, found):
    ledger.lookup = found
    clock.now_ms += 10 * 60 * 1000 + 120_000
    assert_pending(settle(pending))
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    assert settle(pending).success


def test_absence_after_a_duplicate_is_never_final(scheme, ledger):
    ledger.outcome = SubmissionOutcomeUnknownError(41, duplicate=True)
    ledger.lookup = SubmissionLookup("absent", absent_until_ms=2**63)
    relay = scheme()
    assert_pending(settle(relay))
    assert_pending(settle(relay))


def test_a_relayed_payment_stays_valid_past_its_deadline(pending, ledger, clock):
    clock.now_ms += 60 * 60 * 1000
    payload = CANTON_COIN.payload()
    assert pending.verify(payload, payload.accepted).is_valid
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    assert settle(pending).success
    assert rejection(pending, payload) == (c.ERR_EXPIRED, CANTON_COIN.payer)


def test_nothing_is_valid_while_the_store_cannot_be_read(scheme):
    relay = scheme(pending_store=BrokenStore("get"))
    assert rejection(relay, CANTON_COIN.payload()) == (c.ERR_UNEXPECTED_LEDGER_ERROR, None)
    no_hash = CANTON_COIN.payload(preparedTxHash=HASH.upper())
    assert rejection(relay, no_hash) == (c.ERR_MALFORMED_PAYLOAD, None)


def test_a_relay_is_remembered_while_it_is_looked_up(scheme, ledger):
    store = InMemoryPendingSettlementStore()
    ledger.outcome = SubmissionOutcomeUnknownError(41)
    relay = scheme(pending_store=store)
    assert_pending(settle(relay))

    def lookup(**submission):
        raise KeyboardInterrupt

    ledger.lookup_submission = lookup
    with pytest.raises(KeyboardInterrupt):
        settle(relay)
    assert store.get(HASH) is not None


def test_only_the_same_payment_looks_for_the_outcome(pending, ledger):
    """Any other one is refused by verify, and settle does not take that for the outcome."""
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    other = CANTON_COIN.requirements(pay_to=STRANGER)
    payload = CANTON_COIN.payload(other)
    assert rejection(pending, payload)[0] == c.ERR_MERCHANT_MISMATCH
    assert_pending(pending.settle(payload, other))
    malformed = settle(pending, preparedTransaction="YQ==")
    assert (malformed.error_reason, malformed.payer) == (c.ERR_SETTLEMENT_PENDING, None)
    assert not ledger.lookups
    assert settle(pending).success


@pytest.mark.parametrize("keys", [LedgerError("down"), []], ids=["unreadable", "removed"])
def test_a_retry_stays_pending_without_the_keys_of_the_payer(pending, ledger, keys):
    ledger.keys = keys
    assert_pending(settle(pending))
    assert not ledger.lookups


class BrokenStore(InMemoryPendingSettlementStore):
    """A store that fails one of its operations after some calls of it."""

    def __init__(self, broken, after=0):
        super().__init__()
        operation = getattr(self, broken)
        calls = iter(range(after))

        def fail(*args):
            if next(calls, None) is None:
                raise ConnectionError("the store is down")
            return operation(*args)

        setattr(self, broken, fail)


@pytest.mark.parametrize("changes", [{}, {"signature": "YQ=="}], ids=["valid", "invalid"])
@pytest.mark.parametrize("reads", [0, 1])
def test_nothing_is_final_while_the_store_cannot_be_read(scheme, ledger, reads, changes):
    response = settle(scheme(pending_store=BrokenStore("get", after=reads)), **changes)
    assert (response.error_reason, response.transaction) == (c.ERR_SETTLEMENT_PENDING, HASH)
    assert not ledger.submissions


@pytest.mark.parametrize("stored", ["null", "[]", "1", "{}", "not json", json.dumps({"a": 1})])
def test_nothing_is_relayed_after_an_unreadable_entry(scheme, ledger, stored):
    store = InMemoryPendingSettlementStore()
    store.set(HASH, stored)
    assert settle(scheme(pending_store=store)).error_reason == c.ERR_SETTLEMENT_PENDING
    assert not ledger.submissions


def test_a_relay_that_cannot_be_remembered_is_repeated(scheme, ledger):
    ledger.outcome = SubmissionOutcomeUnknownError(41)
    relay = scheme(pending_store=BrokenStore("set"))
    assert_pending(settle(relay))
    assert_pending(settle(relay))
    assert len(ledger.submissions) == 2


def test_a_relay_that_cannot_be_forgotten_stays_pending(scheme, ledger):
    ledger.outcome = SubmissionOutcomeUnknownError(41)
    ledger.lookup = SubmissionLookup("committed", UPDATE_ID)
    relay = scheme(pending_store=BrokenStore("delete"))
    assert_pending(settle(relay))
    assert_pending(settle(relay))


def test_concurrent_settles_relay_once_and_succeed_once(scheme, ledger):
    relayed, release = threading.Event(), threading.Event()

    def execute(*submission):
        relayed.set()
        release.wait(5)
        return UPDATE_ID

    ledger.execute_submission = execute
    relay = scheme()
    responses = []
    first = threading.Thread(target=lambda: responses.append(settle(relay)))
    first.start()
    assert relayed.wait(5)
    assert_pending(settle(relay))
    release.set()
    first.join(5)
    assert [response.success for response in responses] == [True]


def test_a_running_relay_keeps_the_payment_valid(scheme, ledger, clock):
    relay = scheme()

    def execute(*submission):
        clock.now_ms += 60 * 60 * 1000
        payload = CANTON_COIN.payload()
        assert relay.verify(payload, payload.accepted).is_valid
        assert_pending(settle(relay))
        return UPDATE_ID

    ledger.execute_submission = execute
    assert settle(relay).success


def test_a_payment_relayed_while_it_is_refused_stays_pending(scheme, ledger):
    relay = scheme()
    ledger.outcome = SubmissionOutcomeUnknownError(41)

    def read_keys():
        ledger.on_read_keys = lambda: None
        settle(relay)
        ledger.keys = LedgerError("down")

    ledger.on_read_keys = read_keys
    assert_pending(settle(relay))
    assert len(ledger.submissions) == 1


def test_a_payment_committed_while_it_is_refused_stays_pending(scheme, ledger):
    relay = scheme()
    verifying, committed = threading.Event(), threading.Event()
    responses = []
    second = threading.Thread(target=lambda: responses.append(settle(relay)))

    def read_keys():
        verifying.set()
        committed.wait(5)
        ledger.keys = LedgerError("down")

    def execute(*submission):
        ledger.on_read_keys = read_keys
        second.start()
        verifying.wait(5)
        return UPDATE_ID

    ledger.execute_submission = execute
    assert settle(relay).success
    committed.set()
    second.join(5)
    [response] = responses
    assert_pending(response)


def test_a_relay_that_ends_while_it_is_looked_for_is_found(scheme, ledger):
    store = InMemoryPendingSettlementStore()
    relay = scheme(pending_store=store)
    relaying, end = threading.Event(), threading.Event()
    first = threading.Thread(target=lambda: settle(relay))

    def execute(*submission):
        relaying.set()
        end.wait(5)
        raise SubmissionOutcomeUnknownError(41)

    def read_keys():
        ledger.on_read_keys = lambda: None
        first.start()
        relaying.wait(5)
        ledger.keys = LedgerError("down")
        store.get = read_before_the_relay_is_remembered

    def read_before_the_relay_is_remembered(key):
        del store.get
        end.set()
        first.join(5)
        return None

    ledger.on_read_keys = read_keys
    ledger.execute_submission = execute
    assert_pending(settle(relay))
    assert store.get(HASH) is not None


def test_concurrent_retries_answer_a_commit_once(pending, ledger):
    """Every retry has read the pending relay before the first one settles it."""
    retries = 8
    barrier = threading.Barrier(retries)

    def lookup(begin_offset, **submission):
        return SubmissionLookup(*(("committed", UPDATE_ID) if begin_offset < 42 else ("unknown",)))

    ledger.on_read_keys = lambda: barrier.wait(5)
    ledger.lookup_submission = lookup
    # A relay after the commit is a duplicate, and its outcome lies before it.
    ledger.outcome = SubmissionOutcomeUnknownError(42, duplicate=True)
    responses = []
    threads = [
        threading.Thread(target=lambda: responses.append(settle(pending))) for _ in range(retries)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    assert len(responses) == retries
    assert sum(response.success for response in responses) == 1


@pytest.fixture
def altered(monkeypatch):
    """Signs a Canton Coin transfer that carries changes the participant did not make."""

    def alter(**changes):
        transaction = replace(CANTON_COIN.transaction, **changes)
        monkeypatch.setattr(PreparedTransaction, "decode", lambda data: transaction)
        return CANTON_COIN.payload(**CANTON_COIN.signed(transaction).to_dict())

    return alter


@pytest.mark.parametrize("submitters", [(), ("",), (CANTON_COIN.payer, STRANGER)])
def test_the_transaction_must_have_one_submitter(scheme, altered, submitters):
    assert rejection(scheme(), altered(act_as=submitters)) == (c.ERR_MALFORMED_PAYLOAD, None)


def test_the_transaction_must_have_a_command_id(scheme, altered):
    payload = altered(command_id="")
    assert rejection(scheme(), payload) == (c.ERR_MALFORMED_PAYLOAD, CANTON_COIN.payer)


@pytest.mark.parametrize(
    "limits, deadline_ms",
    [
        ({"max_ledger_effective_time": None, "max_record_time": None}, 1785242258497),
        ({"max_record_time": 1785242000000999}, 1785242000000),
        ({}, 1785242258496),
    ],
    ids=["executeBefore", "max record time", "max ledger time"],
)
def test_the_earliest_signed_limit_ends_the_wait(
    scheme, ledger, clock, altered, limits, deadline_ms
):
    payload = altered(**limits)
    ledger.outcome = SubmissionOutcomeUnknownError(41)
    relay = scheme()
    assert relay.settle(payload, payload.accepted).error_reason == c.ERR_SETTLEMENT_PENDING
    clock.now_ms = deadline_ms + 60 * 60 * 1000
    ledger.lookup = SubmissionLookup("absent", absent_until_ms=deadline_ms + 120_000)
    assert relay.settle(payload, payload.accepted).error_reason == c.ERR_SETTLEMENT_PENDING
    ledger.lookup = SubmissionLookup("absent", absent_until_ms=deadline_ms + 120_001)
    assert relay.settle(payload, payload.accepted).error_reason == c.ERR_EXECUTE_FAILED
