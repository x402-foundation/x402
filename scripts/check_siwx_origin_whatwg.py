#!/usr/bin/env python3
"""Differential check: SIWX canonical_origin vs the WHATWG URL parser (Node).

Runs a fixed corpus of edge-case URLs through
x402.extensions.sign_in_with_x._origin.canonical_origin and compares every
result with new URL(url).origin in Node. Exits non-zero on any unexpected
mismatch. Requires node on PATH.

Known divergences (idna package UTS#46 table vs ICU) are listed in
KNOWN_DIVERGENT and reported but do not fail the run.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

from x402.extensions.sign_in_with_x._origin import canonical_origin  # noqa: E402

CORPUS = [
    "https://example.com",
    "https://EXAMPLE.com",
    "https://example.com:443",
    "https://example.com:8443",
    "http://example.com:80",
    "https://example.com/",
    "https://example.com/path?q=1#f",
    "https://user:***@example.com/x",
    "https://bücher.example",
    "https://straße.example",
    "https://faß.example",
    "https://xn--bcher-kva.example",
    "https://xn--strae-oqa.example",
    "https://[::1]",
    "https://[0:0:0:0:0:0:0:1]:443",
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:0:0]",
    "https://[2001:db8:0:0:1:0:0:1]",
    "https://[2001:DB8::1]",
    "https://0x7f.1",
    "https://2130706433",
    "https://0177.0.0.1",
    "https://1.2.3.4.",
    "https://1.2.65535",
    "https://1.0x10",
    "https://0x７f.1",
    "https://０x7f.1",
    "https://0x７f.０.0.1",
    "https://01７7.0.0.1",
    "https://0177。0。0。1",
    "https://1.2.3.４.",
    "https://example.１",
    "https://example.com\\@attacker.com",
    "https://example.com\\foo",
    "  https://example.com  ",
    "https://exa mple.com",
    "https://api%2Eexample.com",
    "https://api%2Fexample.com",
    "https://API.Example.com",
    "https://example.com:99999",
    "ftp://example.com",
    "not-a-url",
    "https://[v1.abc]",
    "https://_dmarc.example.com",
    "https://xn--zz.example",
    "https://xn--a.example",
    "https://xn--.example",
    "https://example.1",
    "https://1.2.3.4.5",
    "https://1.2.3.256",
    "https://09",
    "https://0x",
    "https://☃.example",
    "https://☕.example",
    "https://💩.example",
    "https://ẞ.example",
    "https://a_b.example.com",
    "https:///example.com",
    "https:////example.com",
    "https:/example.com",
    "https:example.com",
    "https://exa\x7fmple.com",
    "https://exa%7Fmple.com",
]

# canonical_origin only accepts http(s); Node also canonicalizes other schemes.
EXPECTED_ERRORS = {"ftp://example.com"}

# idna package vs ICU table differences; reported but allowed to differ.
KNOWN_DIVERGENT = {
    "https://☃.example",
    "https://☕.example",
    "https://💩.example",
    "https://xn--zz.example",
    "https://xn--a.example",
    "https://xn--.example",
    "https://ẞ.example",
}

NODE_SCRIPT = (
    "const data = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\"));"
    "const out = data.map((u) => { try { return new URL(u).origin; } catch (e) { return \"ERR\"; } });"
    "process.stdout.write(JSON.stringify(out));"
)


def python_origin(url: str) -> str:
    try:
        return canonical_origin(url)
    except ValueError:
        return "ERR"


def node_origins(urls: list[str]) -> list[str]:
    proc = subprocess.run(
        ["node", "-e", NODE_SCRIPT],
        input=json.dumps(urls).encode(),
        capture_output=True,
        check=True,
    )
    return json.loads(proc.stdout)


def main() -> int:
    if shutil.which("node") is None:
        print("node not found on PATH; skipping differential check")
        return 0
    node = node_origins(CORPUS)
    unexpected = 0
    for url, node_result in zip(CORPUS, node):
        py_result = python_origin(url)
        if py_result == node_result:
            continue
        if url in EXPECTED_ERRORS and py_result == "ERR":
            continue
        tag = "known" if url in KNOWN_DIVERGENT else "MISMATCH"
        if tag == "MISMATCH":
            unexpected += 1
        print(f"[{tag}] {url!r}: python={py_result!r} node={node_result!r}")
    print(f"{len(CORPUS)} urls checked, {unexpected} unexpected mismatches")
    return 1 if unexpected else 0


if __name__ == "__main__":
    raise SystemExit(main())
