"""Tests for SIWX configured origin normalization."""

from __future__ import annotations

import pytest

from x402.extensions.sign_in_with_x.hooks import normalize_configured_origin


@pytest.mark.parametrize(
    ("configured", "expected"),
    [
        ("https://api.example.com", "https://api.example.com"),
        ("https://api.example.com:443", "https://api.example.com"),
        ("http://api.example.com:80", "http://api.example.com"),
        ("https://api.example.com:8443", "https://api.example.com:8443"),
        ("https://API.Example.com", "https://api.example.com"),
        ("https://bücher.example", "https://xn--bcher-kva.example"),
        ("https://straße.example", "https://xn--strae-oqa.example"),
        ("https://faß.example", "https://xn--fa-hia.example"),
        ("https://API%2EExample.com", "https://api.example.com"),
        ("https://[::1]:8443", "https://[::1]:8443"),
        ("https://[::1]:443", "https://[::1]"),
        ("https://[0:0:0:0:0:0:0:1]:443", "https://[::1]"),
        ("https://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]"),
        ("https://[::ffff:0:0]", "https://[::ffff:0:0]"),
        ("https://[0:0:0:0:0:0:0:0]", "https://[::]"),
        ("https://[2001:db8:0:0:1:0:0:1]", "https://[2001:db8::1:0:0:1]"),
        ("https://0x7f.1", "https://127.0.0.1"),
        ("https://2130706433", "https://127.0.0.1"),
        ("https://0177.0.0.1", "https://127.0.0.1"),
        ("https://1.2.3.4.", "https://1.2.3.4"),
        ("https://1.2.65535", "https://1.2.255.255"),
        ("https://0x７f.1", "https://127.0.0.1"),
        ("https://０x7f.1", "https://127.0.0.1"),
        ("https://0177。0。0。1", "https://127.0.0.1"),
        ("https://1.2.3.４.", "https://1.2.3.4"),
        ("https://_dmarc.example.com", "https://_dmarc.example.com"),
        ("  https://api.example.com  ", "https://api.example.com"),
        ("https:///api.example.com", "https://api.example.com"),
        ("https:////api.example.com", "https://api.example.com"),
        ("https:/api.example.com", "https://api.example.com"),
        ("https:api.example.com", "https://api.example.com"),
        ("https:\\\\api.example.com", "https://api.example.com"),
    ],
)
def test_normalize_configured_origin_matches_whatwg(configured: str, expected: str) -> None:
    assert normalize_configured_origin(configured) == expected


@pytest.mark.parametrize(
    "configured",
    [
        "ftp://api.example.com",
        "https://user:pass@api.example.com",
        "https://api.example.com/path",
        "https://api.example.com?query=1",
        "https://api.example.com#fragment",
        "https://api.example.com:99999",
        "https://exa mple.com",
        "https://api%2Fexample.com",
        "https://example.1",
        "https://1.2.3.4.5",
        "https://1.2.3.256",
        "https://09",
        "https://example.１",
        "https://xn--zz.example",
        "https://xn--a.example",
        "https://xn--.example",
        "https://[v1.abc]",
        "https://exa\x7fmple.com",
        "https://exa%7Fmple.com",
        "https://api.example.com\\foo",
    ],
)
def test_normalize_configured_origin_rejects_invalid_origins(configured: str) -> None:
    with pytest.raises(ValueError):
        normalize_configured_origin(configured)
