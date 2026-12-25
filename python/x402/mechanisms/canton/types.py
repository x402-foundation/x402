"""Canton payment payload and the values it is checked against."""

from __future__ import annotations

import re
from dataclasses import dataclass
from functools import cached_property
from typing import Any

from .constants import (
    ASSET_TRANSFER_METHOD,
    ERR_MISSING_PROOF,
    HASHING_SCHEME_VERSION_V2,
    MAX_PREPARED_TX_HASH_CHARS,
    MAX_SIGNATURE_CHARS,
)
from .errors import MalformedPayloadError, PaymentRejectedError
from .prepared.transaction import PreparedTransaction
from .utils import decode_base64, decode_prepared_transaction, encode_prepared_transaction

_LOWER_HEX = re.compile(r"(?:[0-9a-f]{2})+")

# The ledger writes hashes with the multihash prefix of a 32-byte SHA-256.
_MULTIHASH_PREFIX = "1220"
_MULTIHASH_CHARS = 68


@dataclass(frozen=True)
class InstrumentId:
    """A CIP-56 instrument: the DSO party and "Amulet", or a registrar and its token id."""

    admin: str
    id: str

    def __str__(self) -> str:
        return f"{self.admin}::{self.id}"

    def to_dict(self) -> dict[str, str]:
        return {"admin": self.admin, "id": self.id}

    @classmethod
    def from_extra(cls, extra: dict[str, Any]) -> InstrumentId | None:
        """Read extra.instrumentId, None unless it names both the admin and the id."""
        value = extra.get("instrumentId")
        if not isinstance(value, dict):
            return None
        admin, id = value.get("admin"), value.get("id")
        if not (isinstance(admin, str) and admin and isinstance(id, str) and id):
            return None
        return cls(admin, id)


@dataclass(frozen=True)
class ExactCantonPayload:
    """A prepared transaction with the payer's signature over its hash.

    Attributes:
        prepared_transaction: The transaction as the participant serialized it.
        prepared_tx_hash: Lower-case hex of the hash the payer signed.
        signature: Base64 Ed25519 signature over that hash.
    """

    prepared_transaction: bytes
    prepared_tx_hash: str
    signature: str

    @cached_property
    def transaction(self) -> PreparedTransaction:
        """The transaction inside, decoded on first use.

        Raises:
            MalformedPayloadError: See PreparedTransaction.decode.
        """
        return PreparedTransaction.decode(self.prepared_transaction)

    def to_dict(self) -> dict[str, str]:
        return {
            "assetTransferMethod": ASSET_TRANSFER_METHOD,
            "preparedTransaction": encode_prepared_transaction(self.prepared_transaction),
            "preparedTxHash": self.prepared_tx_hash,
            "signature": self.signature,
            "hashingSchemeVersion": HASHING_SCHEME_VERSION_V2,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ExactCantonPayload:
        """Decode a payment payload. The hash and the signature are still to be verified.

        Raises:
            PaymentRejectedError: A field is missing, not canonical or over its size cap.
        """
        proof: list[Any] = [
            data.get(name) for name in ("preparedTransaction", "preparedTxHash", "signature")
        ]
        if not all(isinstance(value, str) and value for value in proof):
            raise PaymentRejectedError(ERR_MISSING_PROOF, "the signed transaction is incomplete")
        prepared_transaction, prepared_tx_hash, signature = proof
        if data.get("hashingSchemeVersion", HASHING_SCHEME_VERSION_V2) != HASHING_SCHEME_VERSION_V2:
            raise MalformedPayloadError("unsupported hashingSchemeVersion")
        if len(prepared_tx_hash) > MAX_PREPARED_TX_HASH_CHARS or not _LOWER_HEX.fullmatch(
            prepared_tx_hash
        ):
            raise MalformedPayloadError("preparedTxHash is not lower-case hex")
        if len(prepared_tx_hash) == _MULTIHASH_CHARS:
            prepared_tx_hash = prepared_tx_hash.removeprefix(_MULTIHASH_PREFIX)
        if len(signature) > MAX_SIGNATURE_CHARS:
            raise MalformedPayloadError("signature is too long")
        try:
            decode_base64(signature)
            transaction = decode_prepared_transaction(prepared_transaction)
        except ValueError as exc:
            raise MalformedPayloadError(str(exc)) from exc
        return cls(transaction, prepared_tx_hash, signature)
