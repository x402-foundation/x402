"""Payments that MainNet participants prepared, and tools to alter them."""

import base64
import json
from collections.abc import Sequence
from dataclasses import dataclass, replace
from functools import cached_property
from pathlib import Path
from typing import Any

from nacl.signing import SigningKey

from x402.mechanisms.canton.prepared.hashing import hash_prepared_transaction
from x402.mechanisms.canton.prepared.transaction import PreparedTransaction, Value, ValueKind
from x402.mechanisms.canton.prepared.transfer import TransferIntent
from x402.mechanisms.canton.types import ExactCantonPayload, InstrumentId
from x402.mechanisms.canton.utils import decode_prepared_transaction
from x402.schemas import PaymentPayload, PaymentRequirements

# Transactions in their wire form with the hashing scheme V2 hashes that other implementations
# compute for them. The synthetic ones cover the encodings that the transfers do not use.
FIXTURES: dict[str, dict[str, str]] = json.loads(
    (Path(__file__).parent / "fixtures" / "prepared_transactions.json").read_text()
)

NETWORK = "canton:mainnet"
SYNCHRONIZER = "global-domain::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
FACILITATOR = "facilitator::1220aa"
STRANGER = "stranger::1220bb"
KEY = SigningKey(bytes(range(32)))


@dataclass(frozen=True)
class Payment:
    """A prepared transfer and what it was prepared for."""

    fixture: str
    payer: str
    merchant: str
    amount: int
    instrument: InstrumentId
    trusted_parties: tuple[str, ...] = ()

    @cached_property
    def data(self) -> bytes:
        return decode_prepared_transaction(FIXTURES[self.fixture]["preparedTransaction"])

    @cached_property
    def transaction(self) -> PreparedTransaction:
        return PreparedTransaction.decode(self.data)

    @property
    def now_ms(self) -> int:
        """A second after it was prepared."""
        return self.transaction.preparation_time // 1000 + 1000

    def intent(self, **changes: Any) -> TransferIntent:
        intent = TransferIntent(
            sender=self.payer,
            receiver=self.merchant,
            amount=self.amount,
            instrument=self.instrument,
            synchronizer_ids=(SYNCHRONIZER,),
            trusted_parties=self.trusted_parties,
        )
        return replace(intent, **changes)

    def requirements(self, extra: dict[str, Any] | None = None, **changes: Any):
        """The merchant's terms. An extra field given as None is left out."""
        fields = {
            "assetTransferMethod": "transfer-factory",
            "feePayer": FACILITATOR,
            "synchronizerId": SYNCHRONIZER,
            "instrumentId": self.instrument.to_dict(),
            "executeBeforeSeconds": 600,
            **(extra or {}),
        }
        terms = PaymentRequirements(
            scheme="exact",
            network=NETWORK,
            asset=str(self.instrument),
            amount=str(self.amount),
            pay_to=self.merchant,
            max_timeout_seconds=600,
            extra={name: value for name, value in fields.items() if value is not None},
        )
        return terms.model_copy(update=changes)

    def signed(self, transaction: PreparedTransaction | None = None) -> ExactCantonPayload:
        """The payment signed with KEY, or with the signature over an altered transaction."""
        digest = hash_prepared_transaction(transaction or self.transaction)
        signature = base64.b64encode(KEY.sign(digest).signature).decode()
        return ExactCantonPayload(self.data, digest.hex(), signature)

    def payload(self, accepted: PaymentRequirements | None = None, **changes: Any):
        """The signed payment, with changes to its wire fields."""
        return PaymentPayload(
            x402_version=2,
            accepted=accepted or self.requirements(),
            payload={**self.signed().to_dict(), **changes},
        )


_DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc"
_REGISTRAR = (
    "decentralized-usdc-interchain-rep::"
    "12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef"
)

CANTON_COIN = Payment(
    fixture="canton-coin",
    payer="agent::1220ee6e28beea64a00657dc7ccc47f8502d21a2c29a56375456b2c61907758ec45d",
    merchant="Cantex::122090c527c437b93a66a7aa6d44fb641ff7a8386ef95430aed57e59e8e1bba45f53",
    amount=1_000_000,
    instrument=InstrumentId(_DSO, "Amulet"),
)
# The public key of that payer, whose fingerprint its party id ends with.
PAYER_KEY = bytes.fromhex("a3f720fa38c341339af9d1e9da65374e50bb7ba5cc5c17b39445b0efe7cc076f")
# The provider of that merchant's preapproval.
PROVIDER = (
    "Cantex-validator-1::122038c015864f106cfed48bb9106b7c89982368d27956ffcdfda6c38328f0909b8c"
)
# A merchant that is the provider of its own preapproval.
SELF_PROVIDED = replace(
    CANTON_COIN,
    fixture="canton-coin-self-provider",
    merchant="caf5e4e35cfd1669::12209e866b13a9428411eb9db7448726ec31cf0bcf027d0d642a0c38653ba72515a5",
)
REGISTRY_TOKEN = Payment(
    fixture="registry-token",
    payer="usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9",
    merchant="devilXXX::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9",
    amount=10_000_000,
    instrument=InstrumentId(_REGISTRAR, "USDCx"),
    trusted_parties=(
        "Bridge-Operator::1220c8448890a70e65f6906bd48d797ee6551f094e9e6a53e329fd5b2b549334f13f",
        "auth0_007c6643538f2eadd3e573dd05b9::"
        "12205bcc106efa0eaa7f18dc491e5c6f5fb9b0cc68dc110ae66f4ed6467475d7c78e",
    ),
)


def party(name: str) -> Value:
    return Value(ValueKind.PARTY, text=name)


def with_item(value: Value, path: Sequence[int], new: Value) -> Value:
    """Replace the value at a path of item positions."""
    if not path:
        return new
    items = list(value.items)
    items[path[0]] = with_item(items[path[0]], path[1:], new)
    return replace(value, items=tuple(items))


def with_node(transaction: PreparedTransaction, node_id: str, **changes: Any):
    node = replace(transaction.nodes[node_id], **changes)
    return replace(transaction, nodes={**transaction.nodes, node_id: node})


def contract_of(transaction: PreparedTransaction, name: str):
    """The input contract of the template with this name."""
    [contract] = [
        contract
        for contract in transaction.input_contracts.values()
        if contract.template.qualified_name == name
    ]
    return contract


def with_contract(transaction: PreparedTransaction, name: str, **changes: Any):
    contract = replace(contract_of(transaction, name), **changes)
    contracts = {**transaction.input_contracts, contract.contract_id: contract}
    return replace(transaction, input_contracts=contracts)


def without_contract(transaction: PreparedTransaction, name: str):
    removed = contract_of(transaction, name).contract_id
    contracts = {
        contract_id: contract
        for contract_id, contract in transaction.input_contracts.items()
        if contract_id != removed
    }
    return replace(transaction, input_contracts=contracts)
