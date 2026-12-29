"""Canonical origin helpers shared by the SIWX client and server hooks."""

from __future__ import annotations

import ipaddress
from urllib.parse import ParseResult, unquote, urlparse

import idna

_DEFAULT_PORTS: dict[str, int] = {"http": 80, "https": 443}
_FORBIDDEN_HOST_CHARS = frozenset(chr(code) for code in range(0x21)) | frozenset(
    "#%/:<>?@[]^|" + chr(92)
)


def _invalid(origin: str) -> ValueError:
    return ValueError(f'Invalid SIWX origin: "{origin}" is not a valid URL')


def _canonical_host(host: str, origin: str) -> str:
    """Canonicalize a host the way the WHATWG URL parser does."""
    decoded = unquote(host)
    if ":" in decoded:
        if any(char in _FORBIDDEN_HOST_CHARS for char in decoded if char != ":"):
            raise _invalid(origin)
        try:
            return f"[{ipaddress.IPv6Address(decoded).compressed}]"
        except ValueError as exc:
            raise _invalid(origin) from exc

    if any(char in _FORBIDDEN_HOST_CHARS for char in decoded):
        raise _invalid(origin)
    if any(ord(char) > 127 for char in decoded):
        try:
            return idna.encode(decoded, uts46=True, transitional=False).decode("ascii")
        except idna.IDNAError as exc:
            raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host') from exc
    return decoded.lower()


def canonical_netloc(parsed: ParseResult, origin: str) -> str:
    """Canonicalize the host and port the way the WHATWG URL parser does."""
    host = parsed.hostname
    if not host:
        raise _invalid(origin)

    netloc = _canonical_host(host, origin)

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid port') from exc

    if port is not None and port != _DEFAULT_PORTS.get(parsed.scheme.lower()):
        netloc = f"{netloc}:{port}"
    return netloc


def canonical_netloc_from_domain(domain: str, scheme: str) -> str:
    """Canonicalize a declared SIWX domain, which must be a bare host[:port]."""
    if not domain or any(char.isspace() for char in domain):
        raise ValueError(f'Invalid SIWX domain: "{domain}" must be a bare host[:port]')
    parsed = urlparse(f"{scheme}://{domain}")
    if parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
        raise ValueError(f'Invalid SIWX domain: "{domain}" must be a bare host[:port]')
    return canonical_netloc(parsed, domain)


def canonical_origin(url: str) -> str:
    """Return scheme://canonical-netloc for an http(s) URL.

    Path, query, and fragment are ignored; the scheme is lowercased and the host
    goes through :func:`canonical_netloc`.
    """
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f'Invalid SIWX origin: "{url}" is not a valid URL')
    return f"{parsed.scheme.lower()}://{canonical_netloc(parsed, url)}"
