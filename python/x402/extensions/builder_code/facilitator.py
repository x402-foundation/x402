"""Facilitator-side extension for the Builder Code Extension.

At settlement time, the facilitator encodes its wallet code (``w``) into the
ERC-8021 suffix when configured. App code (``a``) and service code(s) (``s``) are
read from the client payment payload extensions, and the facilitator's own
service code may be appended to ``s`` when configured. Settlement metadata
(``m``) comes from the settling mechanism and is never read from the payload.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ...interfaces import FacilitatorExtension
from ...schemas import PaymentPayload, PaymentRequirements
from .cbor import encode_builder_code_suffix
from .types import (
    BUILDER_CODE,
    BUILDER_CODE_PATTERN,
    MAX_CLIENT_SERVICE_CODES,
    MAX_SERVER_SERVICE_CODES,
    BuilderCodeSuffixData,
    DataSuffixContext,
    SettlementMetadata,
)

# Maximum echoed client+server service codes, before the facilitator's own
# MAX_FACILITATOR_SERVICE_CODES reservation is appended. Each side already
# caps its own contribution (MAX_CLIENT_SERVICE_CODES, MAX_SERVER_SERVICE_CODES)
# at declaration time, so this bound is a defensive backstop against a
# malformed or hand-crafted payload rather than something a compliant
# client/server pair could ever hit.
_MAX_ECHOED_SERVICE_CODES = MAX_CLIENT_SERVICE_CODES + MAX_SERVER_SERVICE_CODES


def _extract_client_info(extensions: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return the builder-code map for ``a`` and ``s``, preferring a present ``info`` key."""
    if not extensions:
        return None
    ext = extensions.get(BUILDER_CODE)
    if not isinstance(ext, dict):
        return None
    if "info" not in ext:
        return ext
    info = ext["info"]
    if isinstance(info, dict):
        return info
    return None


def _resolve_service_codes(raw: Any) -> list[str]:
    """Normalize and validate ``s`` from the client payload, keeping valid entries in order and truncating to ``_MAX_ECHOED_SERVICE_CODES``."""
    candidates = [raw] if isinstance(raw, str) else raw if isinstance(raw, list) else []
    valid = [c for c in candidates if isinstance(c, str) and BUILDER_CODE_PATTERN.match(c)]
    return valid[:_MAX_ECHOED_SERVICE_CODES]


@dataclass(frozen=True)
class BuilderCodeFacilitatorExtension(FacilitatorExtension):
    """Facilitator extension that manages builder code attribution at settlement.

    Example:
        ```python
        from x402.extensions.builder_code import BuilderCodeFacilitatorExtension

        facilitator.register_extension(
            BuilderCodeFacilitatorExtension(
                builder_code="bc_my_facilitator",
                service_code="bc_my_facilitator_sdk",  # optional
            )
        )
        ```
    """

    key: str = BUILDER_CODE
    builder_code: str | None = None
    service_code: str | None = None

    def __post_init__(self) -> None:
        if self.builder_code and not BUILDER_CODE_PATTERN.match(self.builder_code):
            raise ValueError(
                f'Invalid builder code: "{self.builder_code}". '
                "Must be 1-32 characters, lowercase alphanumeric and underscores only."
            )
        if self.service_code and not BUILDER_CODE_PATTERN.match(self.service_code):
            raise ValueError(
                f'Invalid builder code: "{self.service_code}". '
                "Must be 1-32 characters, lowercase alphanumeric and underscores only."
            )

    def build_data_suffix(
        self,
        payload: PaymentPayload | DataSuffixContext,
        requirements: PaymentRequirements | None = None,
        metadata: SettlementMetadata | None = None,
    ) -> str | None:
        """Build the ERC-8021 Schema 2 calldata suffix for a settlement transaction.

        On v2 payloads, ``a`` is read from the client's payment payload extensions.
        On v1 payloads, client ``a`` is omitted (no resource-server echo gate); ``s``
        is still read. ``w`` is the facilitator's own code when configured. The
        facilitator's own ``s`` entry (``service_code``) is appended after the echoed
        client/server codes, within its own ``MAX_FACILITATOR_SERVICE_CODES``
        reservation. ``m`` is ``metadata`` from the settling mechanism, or
        ``DataSuffixContext.metadata`` when ``payload`` is a context. It is never
        read from the client payload.

        Args:
            payload: The payment payload being settled, or a ``DataSuffixContext``.
            requirements: The matched payment requirements (unused; attribution comes
                from the client payload echo). Required when ``payload`` is not a
                ``DataSuffixContext``.
            metadata: Facilitator-authored settlement metadata encoded as ``m``.
                When ``payload`` is a ``DataSuffixContext`` and this argument is
                omitted, ``DataSuffixContext.metadata`` is used.

        Returns:
            Hex-encoded ERC-8021 builder-code calldata suffix, or ``None`` when no
            attribution or metadata is present.
        """
        if isinstance(payload, DataSuffixContext):
            payment = payload.payload
            requirements = payload.requirements
            if metadata is None:
                metadata = payload.metadata
        else:
            payment = payload
        if requirements is None:
            raise TypeError("requirements is required")

        info = _extract_client_info(payment.extensions)
        raw_a = info.get("a") if info else None
        # v1 payloads omit `a`: the resource-server echo gate does not run on v1.
        a = (
            raw_a
            if getattr(payment, "x402_version", None) == 2
            and isinstance(raw_a, str)
            and BUILDER_CODE_PATTERN.match(raw_a)
            else None
        )
        echoed_service_codes = _resolve_service_codes(info.get("s") if info else None)
        s = (
            [*echoed_service_codes, self.service_code]
            if self.service_code and self.service_code not in echoed_service_codes
            else echoed_service_codes
        )

        data = BuilderCodeSuffixData(a=a, w=self.builder_code, s=s or None, m=metadata or None)
        if not data.a and not data.w and not data.s and not data.m:
            return None

        return encode_builder_code_suffix(data)
