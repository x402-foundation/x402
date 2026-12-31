"""Canonical origin helpers shared by the SIWX client and server hooks."""

from __future__ import annotations

from urllib.parse import ParseResult, urlparse

import idna

_DEFAULT_PORTS: dict[str, int] = {"http": 80, "https": 443}
_FORBIDDEN_HOST_CHARS = frozenset(chr(code) for code in range(0x21)) | frozenset(
    "#%/:<>?@[]^|" + chr(92) + chr(0x7F)
)


def _invalid(origin: str) -> ValueError:
    return ValueError(f'Invalid SIWX origin: "{origin}" is not a valid URL')


def canonical_netloc(parsed: ParseResult, origin: str) -> str:
    """Canonicalize a host and port: lowercase the host, drop a default port,
    and convert internationalized names to punycode.
    """
    host = parsed.hostname
    if not host:
        raise _invalid(origin)

    if "[" in parsed.netloc or "]" in parsed.netloc:
        if ":" not in host:
            raise _invalid(origin)
        netloc = f"[{host.lower()}]"
    elif any(char in _FORBIDDEN_HOST_CHARS for char in host):
        raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host')
    elif any(ord(char) > 127 for char in host):
        # parsed.hostname lowercases, which can change the IDNA name (e.g. final sigma).
        raw_host = parsed.netloc.rsplit("@", 1)[-1].rsplit(":", 1)[0]
        try:
            netloc = idna.encode(raw_host, uts46=True, transitional=False).decode("ascii")
        except idna.IDNAError as exc:
            raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host') from exc
    else:
        netloc = host.lower()

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid port') from exc

    if port is not None and port != _DEFAULT_PORTS.get(parsed.scheme.lower()):
        netloc = f"{netloc}:{port}"
    return netloc


def canonical_netloc_from_domain(domain: str, scheme: str) -> str:
    """Canonicalize a declared SIWX domain, which must be a bare host[:port]."""
    if not domain or any(char.isspace() for char in domain) or "\\" in domain:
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
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise _invalid(url)
    return f"{parsed.scheme.lower()}://{canonical_netloc(parsed, url)}"
