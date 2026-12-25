"""Signers of the Canton exact scheme, built on a participant's JSON Ledger API."""

from __future__ import annotations

import base64
import time
from collections.abc import Callable, Iterable, Sequence
from datetime import datetime, timezone

try:
    from nacl.exceptions import CryptoError
    from nacl.signing import SigningKey, VerifyKey
except ImportError as e:
    raise ImportError("Canton mechanism requires: pip install x402[canton]") from e

from .constants import MEMO_META_KEY
from .errors import MalformedPayloadError
from .ledger import Holding, LedgerClient
from .prepared.hashing import hash_prepared_transaction
from .prepared.transaction import PreparedTransaction
from .scan import ScanClient
from .signer import SubmissionLookup, TransferRequest
from .types import ExactCantonPayload
from .utils import decode_base64, to_ledger_decimal

_TRANSFER_FACTORY_INTERFACE = (
    "#splice-api-token-transfer-instruction-v1:"
    "Splice.Api.Token.TransferInstructionV1:TransferFactory"
)

# The ledger refuses a request from its future, so it is dated behind a clock that may run ahead.
_REQUESTED_AT_LEAD_SECONDS = 2

# The DER of an Ed25519 key up to its 32 bytes: a SubjectPublicKeyInfo, and a PKCS8 private key
# from its algorithm on, which the version before it and an optional public key after it leave
# unchanged.
_PUBLIC_KEY_HEADER = bytes.fromhex("302a300506032b6570032100")
_PRIVATE_KEY_HEADER = bytes.fromhex("300506032b657004220420")
_PRIVATE_KEY_HEADER_OFFSET = 5


class ExternalPartySigner:
    """ClientCantonSigner of an external party, which holds its own Ed25519 key."""

    def __init__(self, party: str, private_key_pem: str, *, ledger: LedgerClient, scan: ScanClient):
        """Load the key; construction sends no request.

        Args:
            party: The payer. The ledger client's participant hosts it.
            private_key_pem: Its private key in PKCS8 PEM.
            ledger: Reads the holdings and prepares the transfer.
            scan: Resolves the transfer factory.

        Raises:
            ValueError: The key is not an Ed25519 key in PKCS8 PEM.
        """
        self._party = party
        self._key = _read_private_key(private_key_pem)
        self._ledger = ledger
        self._scan = scan

    @property
    def party(self) -> str:
        return self._party

    def prepare_transfer(self, request: TransferRequest) -> bytes:
        """Prepare the transfer, spending unlocked holdings of the payer.

        Raises:
            LedgerError: The participant, Scan or the token registry refused it or failed.
            ValueError: The holdings do not cover the amount.
        """
        instrument = request.instrument
        holdings = self._ledger.read_holdings(self._party, instrument)
        transfer = {
            "sender": self._party,
            "receiver": request.receiver,
            "amount": to_ledger_decimal(request.amount),
            "instrumentId": instrument.to_dict(),
            **_validity(request.execute_before_seconds),
            "inputHoldingCids": _select_inputs(holdings, request.amount),
            "meta": {"values": {MEMO_META_KEY: request.memo} if request.memo else {}},
        }
        factory = self._scan.resolve_transfer_factory(transfer)
        # The time that the lookup took must not shorten the one to settle in.
        transfer.update(_validity(request.execute_before_seconds))
        command = {
            "templateId": _TRANSFER_FACTORY_INTERFACE,
            "contractId": factory.contract_id,
            "choice": "TransferFactory_Transfer",
            "choiceArgument": {
                "expectedAdmin": instrument.admin,
                "transfer": transfer,
                "extraArgs": {"context": factory.choice_context, "meta": {"values": {}}},
            },
        }
        return self._ledger.prepare_submission(self._party, command, factory.disclosed_contracts)

    def sign_prepared(self, prepared_transaction: bytes) -> ExactCantonPayload:
        """Sign the hash of these bytes, computed from them and never taken from a relay."""
        digest = hash_prepared_transaction(PreparedTransaction.decode(prepared_transaction))
        signature = self._key.sign(digest).signature
        return ExactCantonPayload(
            prepared_transaction, digest.hex(), base64.b64encode(signature).decode()
        )


class FacilitatorLedgerSigner:
    """FacilitatorCantonSigner that relays through its participant."""

    def __init__(
        self,
        parties: Sequence[str],
        ledger: LedgerClient,
        *,
        read_signing_keys: Callable[[str], Iterable[bytes]] | None = None,
    ):
        """Configure the relay; construction sends no request.

        Args:
            parties: The parties to relay as, the advertised fee payer first.
            ledger: Submits the transactions and reads their outcome.
            read_signing_keys: Reads the Ed25519 signing keys of a party, each as its 32 bytes or
                as a DER SubjectPublicKeyInfo. The default asks the participant, which serves
                them from Canton 3.5.10 on.
        """
        self._parties = list(parties)
        self._ledger = ledger
        self._read_signing_keys = read_signing_keys or ledger.read_signing_keys

    def get_addresses(self) -> list[str]:
        return list(self._parties)

    def verify_signature(self, payload: ExactCantonPayload, payer: str) -> bytes | None:
        """Return the key of the payer that signed the transaction, None if none did.

        The claimed hash must be the transaction's own. An exception means that the keys could
        not be read.
        """
        try:
            digest = hash_prepared_transaction(payload.transaction)
        except MalformedPayloadError:
            return None
        if digest.hex() != payload.prepared_tx_hash:
            return None
        signature = decode_base64(payload.signature)
        for key in self._read_signing_keys(payer):
            public_key = key.removeprefix(_PUBLIC_KEY_HEADER)
            if _is_signed_by(public_key, digest, signature):
                return public_key
        return None

    def execute_submission(
        self, payload: ExactCantonPayload, payer: str, signing_key: bytes, submission_id: str
    ) -> str:
        """Relay the signed transaction, see LedgerClient.execute_submission."""
        return self._ledger.execute_submission(payload, payer, signing_key, submission_id)

    def lookup_submission(
        self, *, payer: str, submission_id: str, prepared_tx_hash: str, begin_offset: int
    ) -> SubmissionLookup:
        """Find the outcome of a relay, see LedgerClient.lookup_submission."""
        return self._ledger.lookup_submission(
            payer=payer,
            submission_id=submission_id,
            prepared_tx_hash=prepared_tx_hash,
            begin_offset=begin_offset,
        )


def _select_inputs(holdings: list[Holding], amount: int) -> list[str]:
    """Pick the smallest holding that covers the amount, else the largest until they do.

    The larger holdings stay free for concurrent payments.
    """
    ordered = sorted(holdings, key=lambda holding: holding.amount)
    for holding in ordered:
        if holding.amount >= amount:
            return [holding.contract_id]
    selected: list[str] = []
    total = 0
    for holding in reversed(ordered):
        selected.append(holding.contract_id)
        total += holding.amount
        if total >= amount:
            return selected
    raise ValueError(f"the unlocked holdings are {total}, less than the {amount} to pay")


def _validity(seconds: float) -> dict[str, str]:
    """The dates of a transfer that is requested now and may execute for this long."""
    now = time.time()
    return {
        "requestedAt": _timestamp(now - _REQUESTED_AT_LEAD_SECONDS),
        "executeBefore": _timestamp(now + seconds),
    }


def _timestamp(seconds: float) -> str:
    """Write a time since the epoch the way the ledger reads it, e.g. 2026-01-31T09:30:00.250Z."""
    moment = datetime.fromtimestamp(seconds, timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _read_private_key(pem: str) -> SigningKey:
    lines = [line.strip() for line in pem.strip().splitlines()]
    der = base64.b64decode("".join(line for line in lines if not line.startswith("-----")))
    start = _PRIVATE_KEY_HEADER_OFFSET + len(_PRIVATE_KEY_HEADER)
    seed = der[start : start + 32]
    if der[_PRIVATE_KEY_HEADER_OFFSET:start] != _PRIVATE_KEY_HEADER or len(seed) != 32:
        raise ValueError("the private key is not an Ed25519 key in PKCS8 PEM")
    return SigningKey(seed)


def _is_signed_by(public_key: bytes, digest: bytes, signature: bytes) -> bool:
    try:
        VerifyKey(public_key).verify(digest, signature)
    except CryptoError:
        return False
    return True
