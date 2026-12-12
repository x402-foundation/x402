"""Canonical origin helpers shared by the SIWX client and server hooks."""

from __future__ import annotations

from urllib.parse import ParseResult, urlparse

_DEFAULT_PORTS: dict[str, int] = {"http": 80, "https": 443}


def canonical_netloc(parsed: ParseResult, origin: str) -> str:
    """Canonicalize the host and port the way the WHATWG URL parser does."""
    host = parsed.hostname
    if not host:
        raise ValueError(f'Invalid SIWX origin: "{origin}" is not a valid URL')

    if ":" in host:
        netloc = f"[{host}]"
    elif any(ord(char) > 127 for char in host):
        try:
            netloc = host.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host') from exc
    else:
        netloc = host

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid port') from exc

    if port is not None and port != _DEFAULT_PORTS.get(parsed.scheme.lower()):
        netloc = f"{netloc}:{port}"
    return netloc


def canonical_origin(url: str) -> str:
    """Return scheme://canonical-netloc for an http(s) URL.

    Path, query, and fragment are ignored; the scheme is lowercased and the host
    goes through :func:`canonical_netloc`.
    """
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f'Invalid SIWX origin: "{url}" is not a valid URL')
    return f"{parsed.scheme.lower()}://{canonical_netloc(parsed, url)}"
