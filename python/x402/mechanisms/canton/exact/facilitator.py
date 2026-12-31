"""Canton facilitator implementation for the Exact payment scheme (V2)."""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from collections.abc import Collection, Mapping, Sequence
from dataclasses import asdict, dataclass
from typing import Any, Literal

from ....interfaces import FacilitatorContext
from ....pending_settlement_store import InMemoryPendingSettlementStore, PendingSettlementStore
from ....schemas import PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse
from ..constants import (
    ASSET_TRANSFER_METHOD,
    ERR_AMOUNT_MISMATCH,
    ERR_EXECUTE_BEFORE_TOO_FAR,
    ERR_EXECUTE_FAILED,
    ERR_EXPIRED,
    ERR_FEE_PAYER_MISMATCH,
    ERR_INSTRUMENT_ID_MISMATCH,
    ERR_INVALID_NETWORK,
    ERR_MERCHANT_NOT_REGISTERED,
    ERR_SELF_PAYMENT,
    ERR_SETTLEMENT_PENDING,
    ERR_SIGNATURE_INVALID,
    ERR_UNEXPECTED_LEDGER_ERROR,
    ERR_UNSUPPORTED_SCHEME,
    SCHEME_EXACT,
)
from ..errors import (
    LedgerError,
    MalformedPayloadError,
    PaymentRejectedError,
    SubmissionOutcomeUnknownError,
)
from ..prepared.transfer import TransferIntent, assert_transfer
from ..signer import FacilitatorCantonSigner, SubmissionLookup
from ..types import ExactCantonPayload, InstrumentId
from ..utils import parse_atomic_amount
from .settlement_path import prove_settlement_path

logger = logging.getLogger(__name__)

MerchantPolicy = Literal["open", "provider", "allowlist", "provider-or-allowlist"]

# A synchronizer records a transaction up to 60 s after its ledger time, unless it is configured
# otherwise. The rest is a margin.
DEFAULT_LEDGER_TIME_TOLERANCE_SECONDS = 120.0

# What executeBefore must leave for the relay.
_RELAY_MARGIN_MS = 5000

# The ledger writes a hash with the prefix of a multihash, a payload may leave it out.
_CLAIMED_HASH = re.compile(r"(?:1220)?([0-9a-f]{64})")


@dataclass(frozen=True)
class _Payment:
    """A payment that was proven, with what settling it takes.

    Attributes:
        signing_key: The Ed25519 public key the payer signed with.
        commit_deadline_ms: The last ledger time the transaction may commit at.
        proven_at_ms: The time it was proven for.
    """

    signed: ExactCantonPayload
    payer: str
    signing_key: bytes
    commit_deadline_ms: int
    proven_at_ms: int


@dataclass(frozen=True)
class _PendingRelay:
    """What settle remembers of a relay whose outcome it could not read.

    Attributes:
        begin_offset: The ledger end before the relay.
        duplicate: The participant already knew the command, so an earlier relay may have
            committed before begin_offset.
    """

    proven_at_ms: int
    begin_offset: int
    duplicate: bool


class _PendingStoreError(Exception):
    """The store did not tell whether a payment was relayed before."""


class ExactCantonScheme:
    """Verify signed transfers, relay them and report success once they are committed.

    The payer's signature covers the whole transfer, so verification needs nothing but the
    transaction and the payer's public keys, and a relay cannot change it.
    """

    scheme = SCHEME_EXACT
    caip_family = "canton:*"

    def __init__(
        self,
        signer: FacilitatorCantonSigner,
        networks: Sequence[str],
        *,
        synchronizer_id: str | None = None,
        registry_trusted_parties: Mapping[str, Collection[str]] | None = None,
        merchant_policy: MerchantPolicy = "open",
        merchant_allowlist: Collection[str] = (),
        max_execute_before_seconds: float | None = None,
        ledger_time_tolerance_seconds: float = DEFAULT_LEDGER_TIME_TOLERANCE_SECONDS,
        pending_store: PendingSettlementStore | None = None,
    ):
        """Configure synchronous verification and settlement.

        Async applications must run verification and settlement in a worker thread.

        Args:
            signer: The facilitator's participant.
            networks: Networks to settle on, e.g. canton:mainnet.
            synchronizer_id: Synchronizer to advertise, which every transfer must be signed for.
            registry_trusted_parties: The admins whose registry tokens are accepted, each with
                the registry parties that may take part besides it. Canton Coin needs no entry.
            merchant_policy: Whom to relay for: any merchant, those whose preapproval a party of
                this facilitator provides, those on the allowlist, or both of the latter.
            merchant_allowlist: Merchant parties to relay for under an allowlist policy.
            max_execute_before_seconds: How far ahead a transfer's deadline may lie. None sets
                no limit.
            ledger_time_tolerance_seconds: Time after its deadline during which a transaction
                may still be recorded.
            pending_store: Relays whose outcome is not known yet. The default lives in this
                instance and keeps them for 5 minutes. Instances that share one must use one
                participant, since an entry holds an offset of its ledger.

        Raises:
            ValueError: networks names no network.
        """
        if isinstance(networks, str) or not networks:
            raise ValueError("networks must list at least one Canton network")
        self._signer = signer
        self._networks = frozenset(networks)
        self._synchronizer_id = synchronizer_id
        self._trusted_parties = dict(registry_trusted_parties or {})
        self._merchant_policy = merchant_policy
        self._merchant_allowlist = frozenset(merchant_allowlist)
        self._max_execute_before_seconds = max_execute_before_seconds
        self._ledger_time_tolerance_ms = int(ledger_time_tolerance_seconds * 1000)
        self._pending = InMemoryPendingSettlementStore() if pending_store is None else pending_store
        # The transactions being settled now: each hash with the time it was proven for.
        self._settling: dict[str, int] = {}
        self._settling_lock = threading.Lock()

    def get_extra(self, network: str) -> dict[str, Any] | None:
        """Return the fee payer and the synchronizer to advertise, None without either."""
        extra: dict[str, Any] = {}
        addresses = self._signer.get_addresses()
        if addresses:
            extra["feePayer"] = addresses[0]
        if self._synchronizer_id:
            extra["synchronizerId"] = self._synchronizer_id
        return extra or None

    def get_signers(self, network: str) -> list[str]:
        """Return the parties this facilitator relays as."""
        return self._signer.get_addresses()

    def verify(
        self,
        payload: PaymentPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None = None,
    ) -> VerifyResponse:
        """Prove that the payload is a transfer that pays the requirements and can settle now.

        A payment whose relay is open stays valid until settle learns the outcome.
        """
        try:
            relayed_ms = self._open_relay_ms(_claimed_hash(payload))
            payment = self._prove(payload, requirements, relayed_ms)
        except _PendingStoreError:
            return VerifyResponse(
                is_valid=False,
                invalid_reason=ERR_UNEXPECTED_LEDGER_ERROR,
                invalid_message="the pending payments could not be read",
            )
        except PaymentRejectedError as exc:
            return VerifyResponse(
                is_valid=False,
                invalid_reason=exc.reason,
                invalid_message=exc.detail,
                payer=exc.payer,
            )
        return VerifyResponse(is_valid=True, payer=payment.payer)

    def settle(
        self,
        payload: PaymentPayload,
        requirements: PaymentRequirements,
        context: FacilitatorContext | None = None,
    ) -> SettleResponse:
        """Verify the payment, relay it and answer with the updateId it committed under.

        When the outcome of the relay cannot be read, the answer is settlement_pending with the
        transaction's hash. Settling the same payload again then looks for that outcome instead
        of relaying a second time.
        """
        network = requirements.network
        claimed = _claimed_hash(payload)
        try:
            relayed_ms = self._open_relay_ms(claimed)
        except _PendingStoreError:
            return _pending(claimed, None, network)
        try:
            payment = self._prove(payload, requirements, relayed_ms)
        except PaymentRejectedError as exc:
            # An open relay may still commit, so no refusal is final until its outcome is known.
            # Another settle may have relayed the payment in the meantime.
            if relayed_ms is not None or self._may_be_relayed(claimed):
                return _pending(claimed, exc.payer, network)
            return _failure(exc.reason, exc.detail, exc.payer, network)

        key = payment.signed.prepared_tx_hash
        with self._settling_lock:
            if key in self._settling:
                return _pending(key, payment.payer, network)
            self._settling[key] = payment.proven_at_ms
        try:
            # A concurrent settle may have changed it since.
            relay = self._recall(key)
            if relay is None:
                return self._relay(payment, network)
            return self._reconcile(payment, relay, network)
        except _PendingStoreError:
            return _pending(key, payment.payer, network)
        finally:
            with self._settling_lock:
                del self._settling[key]

    def _decode(
        self, payload: PaymentPayload, requirements: PaymentRequirements
    ) -> ExactCantonPayload:
        accepted = payload.accepted
        if accepted.scheme != SCHEME_EXACT or requirements.scheme != SCHEME_EXACT:
            raise PaymentRejectedError(ERR_UNSUPPORTED_SCHEME, "the scheme is not exact")
        if accepted.network != requirements.network or requirements.network not in self._networks:
            raise PaymentRejectedError(
                ERR_INVALID_NETWORK, "the network is not the required one or not served here"
            )
        return ExactCantonPayload.from_dict(payload.payload)

    def _prove(
        self, payload: PaymentPayload, requirements: PaymentRequirements, relayed_ms: int | None
    ) -> _Payment:
        """Prove a payment as of now, or of the time that its open relay was proven for.

        A rejection names the payer as soon as it is known.
        """
        signed = self._decode(payload, requirements)
        act_as = signed.transaction.act_as
        if len(act_as) != 1 or not act_as[0]:
            raise MalformedPayloadError("the transaction does not have one submitter")
        now_ms = _now_ms() if relayed_ms is None else relayed_ms
        try:
            return self._prove_from(act_as[0], signed, requirements, now_ms)
        except PaymentRejectedError as exc:
            exc.payer = act_as[0]
            raise

    def _prove_from(
        self,
        payer: str,
        signed: ExactCantonPayload,
        requirements: PaymentRequirements,
        now_ms: int,
    ) -> _Payment:
        transaction = signed.transaction
        intent = self._read_intent(payer, requirements)
        transfer = assert_transfer(transaction, intent, now_ms)
        provider = prove_settlement_path(transaction, transfer, self._trusted_parties, now_ms)
        if not self._serves(transfer.receiver, provider):
            raise PaymentRejectedError(
                ERR_MERCHANT_NOT_REGISTERED, "this facilitator does not relay for the merchant"
            )
        self._check_deadline(transfer.execute_before_ms, now_ms)
        # The signature comes last, so that keys that cannot be read mask no other rejection.
        try:
            signing_key = self._signer.verify_signature(signed, payer)
        except Exception as exc:
            logger.warning(
                "Canton signature of %s could not be verified",
                signed.prepared_tx_hash,
                exc_info=True,
            )
            raise PaymentRejectedError(
                ERR_UNEXPECTED_LEDGER_ERROR, "the payer's signing keys could not be read"
            ) from exc
        if signing_key is None:
            raise PaymentRejectedError(
                ERR_SIGNATURE_INVALID, "the payer did not sign this transaction"
            )
        if not transaction.command_id:
            raise MalformedPayloadError("the transaction has no command id")
        deadlines = [transfer.execute_before_ms]
        for limit in (transaction.max_ledger_effective_time, transaction.max_record_time):
            if limit is not None:
                deadlines.append(limit // 1000)
        return _Payment(
            signed=signed,
            payer=payer,
            signing_key=signing_key,
            commit_deadline_ms=min(deadlines),
            proven_at_ms=now_ms,
        )

    def _read_intent(self, payer: str, requirements: PaymentRequirements) -> TransferIntent:
        parties = self._signer.get_addresses()
        if payer in parties:
            raise PaymentRejectedError(ERR_SELF_PAYMENT, "the payer is this facilitator")
        extra = requirements.extra
        if extra.get("feePayer") not in parties:
            raise PaymentRejectedError(
                ERR_FEE_PAYER_MISMATCH, "extra.feePayer is not a party of this facilitator"
            )
        if extra.get("assetTransferMethod") != ASSET_TRANSFER_METHOD:
            raise MalformedPayloadError(f"extra.assetTransferMethod is not {ASSET_TRANSFER_METHOD}")
        instrument = InstrumentId.from_extra(extra)
        if instrument is None:
            raise PaymentRejectedError(
                ERR_INSTRUMENT_ID_MISMATCH, "extra.instrumentId names no token"
            )
        try:
            amount = parse_atomic_amount(requirements.amount)
        except ValueError as exc:
            raise PaymentRejectedError(ERR_AMOUNT_MISMATCH, str(exc)) from exc
        memo = extra.get("memo")
        synchronizer_ids = [self._synchronizer_id] if self._synchronizer_id else []
        if "synchronizerId" in extra:
            synchronizer_ids.append(extra["synchronizerId"])
        return TransferIntent(
            sender=payer,
            receiver=requirements.pay_to,
            amount=amount,
            instrument=instrument,
            memo=memo if isinstance(memo, str) else None,
            synchronizer_ids=tuple(synchronizer_ids),
            trusted_parties=self._trusted_parties.get(instrument.admin, ()),
        )

    def _serves(self, merchant: str, provider: str | None) -> bool:
        policy = self._merchant_policy
        if policy == "open":
            return True
        by_provider = (
            policy in ("provider", "provider-or-allowlist")
            and provider in self._signer.get_addresses()
        )
        by_allowlist = (
            policy in ("allowlist", "provider-or-allowlist")
            and merchant in self._merchant_allowlist
        )
        return by_provider or by_allowlist

    def _check_deadline(self, execute_before_ms: int, now_ms: int) -> None:
        ahead_ms = execute_before_ms - now_ms
        if ahead_ms <= _RELAY_MARGIN_MS:
            raise PaymentRejectedError(ERR_EXPIRED, "executeBefore leaves no time to relay")
        limit = self._max_execute_before_seconds
        if limit is not None and ahead_ms > limit * 1000:
            raise PaymentRejectedError(
                ERR_EXECUTE_BEFORE_TOO_FAR, f"executeBefore is more than {limit} s ahead"
            )

    def _relay(self, payment: _Payment, network: str) -> SettleResponse:
        key = payment.signed.prepared_tx_hash
        try:
            update_id = self._signer.execute_submission(
                payment.signed, payment.payer, payment.signing_key, _submission_id(key)
            )
        except SubmissionOutcomeUnknownError as exc:
            logger.warning("Canton relay of %s has no known outcome yet", key, exc_info=True)
            relay = _PendingRelay(payment.proven_at_ms, exc.begin_offset, exc.duplicate)
            self._remember(key, relay)
            return _pending(key, payment.payer, network)
        except LedgerError:
            logger.warning("Canton relay of %s was not submitted", key, exc_info=True)
            return _failure(
                ERR_UNEXPECTED_LEDGER_ERROR,
                "the participant did not take the transfer",
                payment.payer,
                network,
            )
        except Exception:
            logger.warning("Canton relay of %s failed", key, exc_info=True)
            return _failure(
                ERR_EXECUTE_FAILED, "the ledger rejected the transfer", payment.payer, network
            )
        # A commit is not remembered: an answer from memory would let the payment be replayed.
        return _success(update_id, payment.payer, network)

    def _reconcile(self, payment: _Payment, relay: _PendingRelay, network: str) -> SettleResponse:
        """Look for the outcome of an earlier relay."""
        key = payment.signed.prepared_tx_hash
        try:
            found = self._signer.lookup_submission(
                payer=payment.payer,
                submission_id=_submission_id(key),
                prepared_tx_hash=key,
                begin_offset=relay.begin_offset,
            )
        except Exception:
            logger.warning("Canton relay of %s could not be looked up", key, exc_info=True)
            found = SubmissionLookup("unknown")
        final_after_ms = payment.commit_deadline_ms + self._ledger_time_tolerance_ms
        if found.status == "committed":
            answer = _success(found.update_id, payment.payer, network)
        elif found.status == "rejected":
            logger.warning("Canton relay of %s was rejected: %s", key, found.message)
            answer = _failure(
                ERR_EXECUTE_FAILED, "the ledger rejected the transfer", payment.payer, network
            )
        elif (
            found.status == "absent"
            and not relay.duplicate
            and found.absent_until_ms > final_after_ms
        ):
            answer = _failure(
                ERR_EXECUTE_FAILED, "the transfer expired uncommitted", payment.payer, network
            )
        else:
            self._remember(key, relay)
            return _pending(key, payment.payer, network)
        try:
            # A commit is answered once, so never while the relay is still remembered.
            self._pending.delete(key)
        except Exception:
            logger.warning("Canton pending store could not forget %s", key, exc_info=True)
            return _pending(key, payment.payer, network)
        return answer

    def _open_relay_ms(self, key: str) -> int | None:
        """Return the time that a payment was proven for if its relay is open, else None.

        A relay is open while it runs and, if that did not tell its outcome, until settle
        learns it.

        Raises:
            _PendingStoreError: There may be an open relay.
        """
        if not key:
            return None
        # In this order: a settle remembers its relay before it leaves _settling.
        running_ms = self._settling.get(key)
        relay = self._recall(key)
        return running_ms if relay is None else relay.proven_at_ms

    def _may_be_relayed(self, key: str) -> bool:
        try:
            return self._open_relay_ms(key) is not None
        except _PendingStoreError:
            return True

    def _recall(self, key: str) -> _PendingRelay | None:
        """Return the relay of a payment whose outcome is not known, None if there is none.

        Raises:
            _PendingStoreError: There may be one, so the payment must not be relayed.
        """
        try:
            stored = self._pending.get(key)
            return None if stored is None else _PendingRelay(**json.loads(stored))
        except Exception as exc:
            logger.warning("Canton pending store could not recall %s", key, exc_info=True)
            raise _PendingStoreError from exc

    def _remember(self, key: str, relay: _PendingRelay) -> None:
        try:
            self._pending.set(key, json.dumps(asdict(relay)))
        except Exception:
            # Without the entry the payment is relayed again, which the ledger refuses, until its
            # deadline. From then on it is answered as expired, even if it committed.
            logger.error("Canton pending store could not remember %s", key, exc_info=True)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _claimed_hash(payload: PaymentPayload) -> str:
    """The transaction hash that a payload claims, "" for none. Proving the payload proves it."""
    claimed = payload.payload.get("preparedTxHash")
    match = _CLAIMED_HASH.fullmatch(claimed) if isinstance(claimed, str) else None
    return match[1] if match else ""


def _submission_id(prepared_tx_hash: str) -> str:
    """Every relay of a transaction uses the same id."""
    return f"x402-settle-{prepared_tx_hash}"


def _success(update_id: str, payer: str, network: str) -> SettleResponse:
    return SettleResponse(success=True, payer=payer, transaction=update_id, network=network)


def _failure(
    reason: str, message: str, payer: str | None, network: str, transaction: str = ""
) -> SettleResponse:
    return SettleResponse(
        success=False,
        error_reason=reason,
        error_message=message,
        payer=payer,
        transaction=transaction,
        network=network,
    )


def _pending(prepared_tx_hash: str, payer: str | None, network: str) -> SettleResponse:
    message = "the outcome of the transfer is not known yet"
    return _failure(ERR_SETTLEMENT_PENDING, message, payer, network, prepared_tx_hash)
