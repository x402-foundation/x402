"""The payer's and the facilitator's signer."""

import base64
from dataclasses import replace
from types import SimpleNamespace

import pytest

from x402.mechanisms.canton import signers as module
from x402.mechanisms.canton.errors import MalformedPayloadError
from x402.mechanisms.canton.ledger import Holding
from x402.mechanisms.canton.scan import TransferFactory
from x402.mechanisms.canton.signer import SubmissionLookup, TransferRequest
from x402.mechanisms.canton.signers import ExternalPartySigner, FacilitatorLedgerSigner

from .helpers import CANTON_COIN, FACILITATOR, KEY, PAYER_KEY, REGISTRY_TOKEN

ONE = 10_000_000_000


def pem(der: bytes) -> str:
    body = base64.encodebytes(der).decode()
    return f"-----BEGIN PRIVATE KEY-----\n{body}-----END PRIVATE KEY-----\n"


SEED = bytes(KEY)
PKCS8 = bytes.fromhex("302e020100300506032b657004220420") + SEED
# RFC 5958 with the public key after the private one.
PKCS8_V2 = (
    bytes.fromhex("3051020101300506032b657004220420")
    + SEED
    + bytes.fromhex("812100")
    + bytes(KEY.verify_key)
)


class Participant:
    """Holds the payer's holdings and prepares whatever it is asked to."""

    def __init__(self, *amounts):
        self.holdings = [Holding(f"{index:02x}", amount) for index, amount in enumerate(amounts)]
        self.prepared = []

    def read_holdings(self, party, instrument):
        assert (party, instrument) == (CANTON_COIN.payer, CANTON_COIN.instrument)
        return self.holdings

    def prepare_submission(self, party, command, disclosed_contracts):
        self.prepared.append((party, command, disclosed_contracts))
        return CANTON_COIN.data


class Scan:
    def resolve_transfer_factory(self, transfer):
        self.transfer = dict(transfer)
        return TransferFactory("00aa", {"values": {"key": "value"}}, [{"contractId": "00aa"}])


def signer(*amounts):
    participant, scan = Participant(*amounts), Scan()
    return (
        ExternalPartySigner(CANTON_COIN.payer, pem(PKCS8), ledger=participant, scan=scan),
        participant,
        scan,
    )


def request(amount=ONE, memo=None):
    return TransferRequest(CANTON_COIN.merchant, amount, CANTON_COIN.instrument, 60, memo)


def test_prepares_the_transfer(monkeypatch):
    # The lookup of the factory takes a minute.
    times = iter([1_785_000_000.25, 1_785_000_060.25])
    monkeypatch.setattr(module, "time", SimpleNamespace(time=lambda: next(times)))
    payer, participant, scan = signer(ONE)
    assert payer.party == CANTON_COIN.payer
    assert payer.prepare_transfer(request(memo="order-1")) == CANTON_COIN.data
    transfer = {
        "sender": CANTON_COIN.payer,
        "receiver": CANTON_COIN.merchant,
        "amount": "1.0000000000",
        "instrumentId": CANTON_COIN.instrument.to_dict(),
        "requestedAt": "2026-07-25T17:19:58.250Z",
        "executeBefore": "2026-07-25T17:21:00.250Z",
        "inputHoldingCids": ["00"],
        "meta": {"values": {"x402.memo": "order-1"}},
    }
    assert scan.transfer == transfer
    transfer["requestedAt"] = "2026-07-25T17:20:58.250Z"
    transfer["executeBefore"] = "2026-07-25T17:22:00.250Z"
    [(party, command, disclosed)] = participant.prepared
    assert party == CANTON_COIN.payer
    assert disclosed == [{"contractId": "00aa"}]
    assert command == {
        "templateId": (
            "#splice-api-token-transfer-instruction-v1:"
            "Splice.Api.Token.TransferInstructionV1:TransferFactory"
        ),
        "contractId": "00aa",
        "choice": "TransferFactory_Transfer",
        "choiceArgument": {
            "expectedAdmin": CANTON_COIN.instrument.admin,
            "transfer": transfer,
            "extraArgs": {"context": {"values": {"key": "value"}}, "meta": {"values": {}}},
        },
    }


def test_the_memo_is_optional():
    payer, _, scan = signer(ONE)
    payer.prepare_transfer(request())
    assert scan.transfer["meta"] == {"values": {}}


@pytest.mark.parametrize(
    "amounts, inputs",
    [
        ((5 * ONE, 2 * ONE, 3 * ONE), ["01"]),
        ((ONE, ONE // 2), ["00"]),
        ((ONE // 4, ONE // 2, ONE // 2), ["02", "01"]),
        ((ONE // 4, ONE // 2, ONE // 4), ["01", "02", "00"]),
    ],
    ids=["smallest that covers", "exactly", "largest first", "all"],
)
def test_selects_inputs(amounts, inputs):
    payer, _, scan = signer(*amounts)
    payer.prepare_transfer(request())
    assert scan.transfer["inputHoldingCids"] == inputs


@pytest.mark.parametrize("amounts", [(), (ONE // 2, ONE // 4)])
def test_the_holdings_must_cover_the_amount(amounts):
    payer, participant, _ = signer(*amounts)
    with pytest.raises(ValueError, match="less than the 10000000000 to pay"):
        payer.prepare_transfer(request())
    assert not participant.prepared


@pytest.mark.parametrize("der", [PKCS8, PKCS8_V2])
def test_signs_with_a_pkcs8_key(der):
    payer = ExternalPartySigner(CANTON_COIN.payer, pem(der), ledger=None, scan=None)
    assert payer.sign_prepared(CANTON_COIN.data) == CANTON_COIN.signed()


def test_signs_no_unreadable_transaction():
    payer, _, _ = signer()
    with pytest.raises(MalformedPayloadError):
        payer.sign_prepared(CANTON_COIN.data + b"\0")


@pytest.mark.parametrize(
    "key",
    [
        "",
        SEED.hex(),
        base64.b64encode(SEED).decode(),
        pem(PKCS8[:-1]),
        pem(PKCS8.replace(bytes.fromhex("2b6570"), bytes.fromhex("2b656e"))),
        pem(PKCS8).replace("M", "*"),
    ],
    ids=["empty", "hex", "a bare seed", "truncated", "x25519", "not base64"],
)
def test_refuses_other_keys_without_quoting_them(key):
    with pytest.raises(ValueError) as error:
        ExternalPartySigner(CANTON_COIN.payer, key, ledger=None, scan=None)
    assert not key or key not in str(error.value)


def test_the_facilitator_reads_keys_from_its_participant_by_default():
    ledger = SimpleNamespace(read_signing_keys=lambda party: [PAYER_KEY, bytes(KEY.verify_key)])
    relay = FacilitatorLedgerSigner([FACILITATOR], ledger)
    assert relay.get_addresses() == [FACILITATOR]
    signing_key = relay.verify_signature(CANTON_COIN.signed(), CANTON_COIN.payer)
    assert signing_key == bytes(KEY.verify_key)


def test_the_facilitator_may_read_keys_elsewhere():
    asked = []

    def read_signing_keys(party):
        asked.append(party)
        # A DER SubjectPublicKeyInfo.
        return iter([bytes.fromhex("302a300506032b6570032100") + bytes(KEY.verify_key)])

    ledger = SimpleNamespace(read_signing_keys=None)
    relay = FacilitatorLedgerSigner([FACILITATOR], ledger, read_signing_keys=read_signing_keys)
    signed = CANTON_COIN.signed()
    assert relay.verify_signature(signed, CANTON_COIN.payer) == bytes(KEY.verify_key)
    assert asked == [CANTON_COIN.payer]
    other = replace(signed, prepared_tx_hash=REGISTRY_TOKEN.signed().prepared_tx_hash)
    assert relay.verify_signature(other, CANTON_COIN.payer) is None


def test_the_facilitator_relays_through_its_participant():
    calls = []

    class Ledger:
        read_signing_keys = None

        def execute_submission(self, *arguments):
            calls.append(arguments)
            return "1220cd"

        def lookup_submission(self, **submission):
            calls.append(submission)
            return SubmissionLookup("absent")

    relay = FacilitatorLedgerSigner([FACILITATOR], Ledger())
    execution = (CANTON_COIN.signed(), CANTON_COIN.payer, PAYER_KEY, "x402-settle-ab")
    assert relay.execute_submission(*execution) == "1220cd"
    submission = {
        "payer": CANTON_COIN.payer,
        "submission_id": "x402-settle-ab",
        "prepared_tx_hash": "ab" * 32,
        "begin_offset": 41,
    }
    assert relay.lookup_submission(**submission) == SubmissionLookup("absent")
    assert calls == [execution, submission]
