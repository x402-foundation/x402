#!/usr/bin/env python3
"""Census-stress runner: validates the out-of-domain fixture with the reference
Python implementation (draft-2/check-python.py), unmodified. Exits nonzero on any
expectation miss. Tested with Python 3.12 + cryptography (50.0.0 and 51.0.0)."""
import json
import importlib.util
from pathlib import Path

root = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("x402check", root / ".." / ".." / "draft-2" / "check-python.py")
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

keys = json.loads((root / ".." / "key-set.json").read_bytes())
fixture = json.loads((root / "record.json").read_bytes())

reason = ref.evaluate(fixture, keys)
verdict = "valid" if reason is None else "invalid"
assert verdict == fixture["expect"]["verdict"], (verdict, reason or "expected valid, got invalid")

# Pre-registered expected output (stated in advance in README.md):
# every x402 check unmeasured, no denominator invented.
record = fixture["record"]
assert record["profile"] == "x402-measurement-profile/draft-2"
assert record["checks"] == [], "no x402 check may be reported from a listing census"
assert len(record["not_measured"]) == 6, "all six defined x402 checks must sit in not_measured"
assert record["definition"]["population"]["size"] == 6423
measured = sum(c["checked"] for c in record["checks"])
assert measured == 0

print(json.dumps({
    "fixture": "census-stress",
    "verdict": verdict,
    "x402_checks_measured": measured,
    "x402_checks_unmeasured": len(record["not_measured"]),
    "population_size": record["definition"]["population"]["size"],
    "size_minus_checked": record["definition"]["population"]["size"] - measured,
    "denominator_invented": False,
    "population_sha256": record["definition"]["population"]["sha256"],
    "scope": "out-of-domain stress fixture; NOT an x402 conformance result",
}, separators=(",", ":")))
