"""Client that resolves transfer factories on Scan and on token registries."""

from __future__ import annotations

import random
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import httpx

from .errors import LedgerError
from .ledger import DEFAULT_TIMEOUT_SECONDS, Token, request_json

_FACTORY_PATH = "/registry/transfer-instruction/v1/transfer-factory"
_RETRY_PAUSES_SECONDS = (0.4, 0.8, 1.6)
_MAX_JITTER_SECONDS = 0.15


@dataclass(frozen=True)
class TransferFactory:
    """The contract a transfer is exercised on.

    Attributes:
        choice_context: What the registry adds to the transfer's arguments.
        disclosed_contracts: The contracts the transfer uses that its sender cannot see.
    """

    contract_id: str
    choice_context: dict[str, Any]
    disclosed_contracts: list[dict[str, Any]]


class ScanClient:
    """Resolves the transfer factory of an instrument.

    Canton Coin's comes from the Scan of a super validator, a registry token's from the
    registry of its admin. Safe to use from several threads.
    """

    def __init__(
        self,
        scan_url: str,
        *,
        fallback_urls: Sequence[str] = (),
        token: Token | None = None,
        token_registries: Mapping[str, str] | None = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        client: httpx.Client | None = None,
    ):
        """Configure access to Scan; construction sends no request.

        Args:
            scan_url: Base URL of a super validator's Scan.
            fallback_urls: Further Scans to try when that one keeps failing.
            token: Bearer token for the Scans, or a function that returns the current one. Token
                registries never receive it.
            token_registries: Base URL of the token registry by instrument admin.
            timeout_seconds: HTTP timeout.
            client: HTTP client to use as it is configured. Its owner closes it.
        """
        self._scan_urls = [url.rstrip("/") for url in (scan_url, *fallback_urls)]
        self._token = token
        self._registries = dict(token_registries or {})
        self._client = client or httpx.Client(timeout=timeout_seconds)
        self._owns_client = client is None

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def resolve_transfer_factory(self, transfer: dict[str, Any]) -> TransferFactory:
        """Resolve the factory for a transfer, given as the TransferFactory_Transfer argument."""
        admin = transfer["instrumentId"]["admin"]
        registry = self._registries.get(admin)
        if registry is None:
            urls = [url + _FACTORY_PATH for url in self._scan_urls]
            token = self._token
        else:
            registrar = f"/api/token-standard/v0/registrars/{quote(admin, safe='')}"
            urls = [registry.rstrip("/") + registrar + _FACTORY_PATH]
            token = None
        answer = self._post(
            urls,
            token,
            {
                "choiceArguments": {
                    "expectedAdmin": admin,
                    "transfer": transfer,
                    "extraArgs": {"context": {"values": {}}, "meta": {"values": {}}},
                },
                "excludeDebugFields": True,
            },
        )
        try:
            context = answer["choiceContext"]
            return TransferFactory(
                contract_id=answer["factoryId"],
                choice_context=context["choiceContextData"],
                disclosed_contracts=context["disclosedContracts"],
            )
        except (KeyError, TypeError) as exc:
            raise LedgerError("the registry returned no transfer factory") from exc

    def _post(self, urls: list[str], token: Token | None, body: Any) -> Any:
        """Send to each URL in turn, retrying overload, server and connection errors."""
        for url in urls:
            for pause in (*_RETRY_PAUSES_SECONDS, None):
                try:
                    return request_json(self._client, "POST", url, token=token, body=body)
                except LedgerError as exc:
                    if exc.status is not None and exc.status != 429 and exc.status < 500:
                        raise
                    failure = exc
                if pause is not None:
                    time.sleep(pause + random.uniform(0, _MAX_JITTER_SECONDS))
        raise failure
