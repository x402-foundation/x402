"""Canonical origin helpers shared by the SIWX client and server hooks."""

from __future__ import annotations

import ipaddress
from urllib.parse import ParseResult, unquote, urlparse

import idna

_DEFAULT_PORTS: dict[str, int] = {"http": 80, "https": 443}
_FORBIDDEN_HOST_CHARS = frozenset(chr(code) for code in range(0x21)) | frozenset(
    "#%/:<>?@[]^|" + chr(92) + chr(0x7F)
)


def _invalid(origin: str) -> ValueError:
    return ValueError(f'Invalid SIWX origin: "{origin}" is not a valid URL')


_C0_AND_SPACE = "".join(chr(code) for code in range(0x21))


def parse_http_url(url: str) -> ParseResult:
    """Parse an http(s) URL the way the WHATWG URL parser splits it.

    Leading/trailing C0 controls and spaces are stripped, ASCII tabs and
    newlines are removed, and for http(s) backslashes act as slashes.
    """
    cleaned = url.strip(_C0_AND_SPACE)
    cleaned = cleaned.replace("\t", "").replace("\n", "").replace("\r", "")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() in ("http", "https"):
        # WHATWG special URLs treat any run of slashes/backslashes after the
        # scheme as the authority separator: "https:example.com",
        # "https:/example.com", and "https:///example.com" all name
        # https://example.com.
        rest = cleaned.split(":", 1)[1] if ":" in cleaned else ""
        rest = rest.lstrip("/\\").replace("\\", "/")
        parsed = urlparse(f"{parsed.scheme}://{rest}")
    return parsed


def _format_ipv6(addr: ipaddress.IPv6Address) -> str:
    """Serialize an IPv6 address the way the WHATWG URL parser does.

    Prints all eight hextets in lowercase hex (so IPv4-mapped addresses stay
    hextets rather than dotted quads) and compresses the leftmost longest run
    of zero hextets to "::".
    """
    hextets = [int.from_bytes(addr.packed[i : i + 2], "big") for i in range(0, 16, 2)]
    best_start = -1
    best_len = 0
    run_start = -1
    for index, value in enumerate(hextets + [1]):
        if value == 0:
            if run_start == -1:
                run_start = index
        elif run_start != -1:
            if index - run_start > best_len:
                best_start, best_len = run_start, index - run_start
            run_start = -1
    if best_len < 2:
        return ":".join(f"{hextet:x}" for hextet in hextets)
    head = ":".join(f"{hextet:x}" for hextet in hextets[:best_start])
    tail = ":".join(f"{hextet:x}" for hextet in hextets[best_start + best_len :])
    return f"{head}::{tail}"


def _parse_ipv4_number(part: str) -> int | None:
    """Parse one WHATWG IPv4 number (decimal, 0x hex, or leading-0 octal)."""
    if not part:
        return None
    radix = 10
    if part[:2] in ("0x", "0X"):
        radix = 16
        part = part[2:]
    elif len(part) >= 2 and part[0] == "0":
        radix = 8
        part = part[1:]
    if not part:
        return 0
    digits = {10: "0123456789", 16: "0123456789abcdefABCDEF", 8: "01234567"}[radix]
    if any(char not in digits for char in part):
        return None
    return int(part, radix)


def _ends_in_number(host: str) -> bool:
    """WHATWG "ends in a number" check that switches on the IPv4 parser."""
    if not host:
        return False
    parts = host.split(".")
    if parts[-1] == "":
        if len(parts) == 1:
            return False
        parts = parts[:-1]
    last = parts[-1]
    if last and all(char in "0123456789" for char in last):
        return True
    return _parse_ipv4_number(last) is not None


def _parse_ipv4(host: str) -> str | None:
    """Parse a WHATWG IPv4 host into a dotted quad, or return None."""
    if host.endswith("."):
        host = host[:-1]
    parts = host.split(".")
    if len(parts) > 4 or any(part == "" for part in parts):
        return None
    numbers: list[int] = []
    for part in parts:
        number = _parse_ipv4_number(part)
        if number is None:
            return None
        numbers.append(number)
    if any(number > 255 for number in numbers[:-1]):
        return None
    if numbers[-1] >= 256 ** (5 - len(numbers)):
        return None
    ipv4 = numbers[-1]
    for index, number in enumerate(numbers[:-1]):
        ipv4 += number * 256 ** (3 - index)
    return ".".join(str((ipv4 >> shift) & 0xFF) for shift in (24, 16, 8, 0))


def _canonical_host(host: str, origin: str) -> str:
    """Canonicalize a host the way the WHATWG URL parser does.

    Known divergence: the idna package's UTS#46 tables reject some symbols
    that Node/ICU punycodes (for example U+2603), and may map a few uppercase
    letters differently than a given ICU version.
    """
    decoded = unquote(host)
    if ":" in decoded:
        if any(char in _FORBIDDEN_HOST_CHARS for char in decoded if char != ":"):
            raise _invalid(origin)
        try:
            return f"[{_format_ipv6(ipaddress.IPv6Address(decoded))}]"
        except ValueError as exc:
            raise _invalid(origin) from exc

    if any(ord(char) > 127 for char in decoded):
        try:
            mapped = idna.encode(decoded, uts46=True, transitional=False).decode("ascii")
        except idna.IDNAError as exc:
            raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host') from exc
    else:
        mapped = decoded

    for label in mapped.split("."):
        if label[:4].lower() == "xn--":
            try:
                idna.decode(label)
            except idna.IDNAError as exc:
                raise ValueError(f'Invalid SIWX origin: "{origin}" has an invalid host') from exc

    if any(char in _FORBIDDEN_HOST_CHARS for char in mapped):
        raise _invalid(origin)
    if _ends_in_number(mapped):
        ipv4 = _parse_ipv4(mapped)
        if ipv4 is None:
            raise _invalid(origin)
        return ipv4
    return mapped.lower()


def canonical_netloc(parsed: ParseResult, origin: str) -> str:
    """Canonicalize the host and port the way the WHATWG URL parser does."""
    host = parsed.hostname
    if not host:
        raise _invalid(origin)
    if ("[" in parsed.netloc or "]" in parsed.netloc) and ":" not in host:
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
    parsed = parse_http_url(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError(f'Invalid SIWX origin: "{url}" is not a valid URL')
    return f"{parsed.scheme.lower()}://{canonical_netloc(parsed, url)}"
