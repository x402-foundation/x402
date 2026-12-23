#!/usr/bin/env python3
"""Separate offline Python implementation of draft-1, draft-2 and draft-3 record validation; no JS calls."""
import base64
import datetime
import hashlib
import json
import math
from pathlib import Path
import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

ROOT = Path(__file__).resolve().parent
DRAFT1 = "x402-measurement-profile/draft-1"
DRAFT2 = "x402-measurement-profile/draft-2"
DRAFT3 = "x402-measurement-profile/draft-3"
PROBE_LEVELS = ["listing", "unpaid_request", "paid_call", "chain_read", "permissioned"]
UNITS = ["host", "resource", "payment_option", "payment", "wallet"]
TERMS_V1 = ["payment_required", "listing", "none"]
TERMS_V2 = ["header", "body", "both", "listing", "none", "mixed", "unobserved"]
NOT_MEASURED_REASONS = ["no_permission", "out_of_scope", "fetch_failed", "not_defined"]

CHECKS_V1 = {
    "x402.payto-nonzero": {"level": "passive", "defined": True},
    "x402.replay-protection": {"level": "permissioned", "defined": True},
    "x402.settle-idempotency": {"level": "permissioned", "defined": True},
    "x402.payto-key-storage": {"level": "permissioned", "defined": False},
}
CHECKS_V2 = {
    **CHECKS_V1,
    "x402.availability": {"level": "passive", "defined": True, "http": True, "probes": ["unpaid_request"]},
    "x402.challenge-correctness": {"level": "passive", "defined": True, "http": True, "probes": ["unpaid_request"]},
}
CHECKS_V3 = {
    "x402.payto-nonzero": {
        "level": "passive",
        "defined": True,
        "terms": True,
        "probes": ["listing", "unpaid_request", "paid_call", "permissioned"],
    },
    "x402.availability": {"level": "passive", "defined": True, "http": True, "probes": ["unpaid_request"]},
    "x402.challenge-correctness": {"level": "passive", "defined": True, "http": True, "probes": ["unpaid_request"]},
    "x402.client-intent-nonce": {"level": "passive", "defined": True, "probes": ["paid_call", "permissioned"]},
    "x402.seller-retry-idempotency": {"level": "permissioned", "defined": True, "probes": ["permissioned"]},
    "x402.replay-protection": {"level": "permissioned", "defined": True, "probes": ["permissioned"]},
    "x402.payto-key-storage": {"level": "permissioned", "defined": False},
}


def loads(value):
    def invalid_constant(token):
        raise ValueError("non-JSON number: " + token)

    return json.loads(value, parse_constant=invalid_constant)


def integer(value):
    return type(value) in (int, float) and 0 <= value <= 9007199254740991 and int(value) == value


def valid_unicode_string(value):
    return all(not (0xd800 <= ord(c) <= 0xdfff or 0xfdd0 <= ord(c) <= 0xfdef or (ord(c) & 0xffff) >= 0xfffe) for c in value)


def valid_unicode_tree(value):
    stack = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str) and not valid_unicode_string(item):
            return False
        if isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, dict):
            for key, child in item.items():
                if not valid_unicode_string(key):
                    return False
                stack.append(child)
    return True


def jcs(value):
    if not valid_unicode_tree(value):
        raise ValueError("invalid_unicode")
    return serialize_jcs(value)


def serialize_jcs(value):
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(serialize_jcs(key) + ":" + serialize_jcs(value[key]) for key in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(serialize_jcs(item) for item in value) + "]"
    if isinstance(value, float):
        if not integer(value):
            raise ValueError("profile counts must be integers")
        return str(int(value))
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def sha(value):
    return hashlib.sha256(value.encode() if isinstance(value, str) else value).hexdigest()


def pin(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def only(value, fields):
    return isinstance(value, dict) and set(value) <= set(fields)


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value):
        return False
    try:
        dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m-%dT%H:%M:%SZ") == value
    except ValueError:
        return False


def table_for(profile):
    if profile == DRAFT3:
        return CHECKS_V3
    if profile == DRAFT2:
        return CHECKS_V2
    return CHECKS_V1


def malformed(record):
    if not only(record, ["profile", "kid", "definition", "checks", "not_measured", "signature"]):
        return True
    profile = record.get("profile")
    if profile not in [DRAFT1, DRAFT2, DRAFT3]:
        return True
    v2_plus = profile in [DRAFT2, DRAFT3]
    v3 = profile == DRAFT3
    for name in ["kid", "signature"]:
        if name in record and not isinstance(record[name], str):
            return True
    if "definition" in record:
        definition = record["definition"]
        allowed_def = (
            ["probe_level", "unit", "population", "as_of", "terms_source"]
            + (["method", "observations"] if v2_plus else [])
            + (["permission"] if v3 else [])
        )
        if not only(definition, allowed_def):
            return True
        allowed_enums = {
            "probe_level": PROBE_LEVELS,
            "unit": UNITS,
            "terms_source": TERMS_V2 if v2_plus else TERMS_V1,
        }
        if any(name in definition and definition[name] not in values for name, values in allowed_enums.items()):
            return True
        if "as_of" in definition and not timestamp(definition["as_of"]):
            return True
        for name in ["population", "method", "observations"]:
            if name not in definition:
                continue
            ref = definition[name]
            if not only(ref, ["uri", "sha256"] + (["size"] if name == "population" else [])) or not isinstance(ref.get("uri"), str):
                return True
            if "size" in ref and not integer(ref["size"]):
                return True
        if "permission" in definition:
            perm = definition["permission"]
            if definition.get("probe_level") != "permissioned" or not only(perm, ["granted_by", "scope", "as_of", "sha256"]):
                return True
            if not nonempty(perm.get("granted_by")) or not nonempty(perm.get("scope")) or not timestamp(perm.get("as_of")):
                return True
    else:
        definition = {}
    if not isinstance(record.get("checks"), list) or not isinstance(record.get("not_measured"), list):
        return True
    ids = set()
    for bucket in ["checks", "not_measured"]:
        for check in record[bucket]:
            allowed_item = ["id", "level", "checked", "failed"] if bucket == "checks" else (["id", "level", "reason"] if v3 else ["id", "level"])
            if not only(check, allowed_item):
                return True
            if not isinstance(check.get("id"), str) or check.get("level") not in ["passive", "permissioned"] or check["id"] in ids:
                return True
            ids.add(check["id"])
            if bucket == "checks":
                if not integer(check.get("checked")) or not integer(check.get("failed")) or check["failed"] > check["checked"]:
                    return True
                size = definition.get("population", {}).get("size") if isinstance(definition.get("population"), dict) else None
                if integer(size) and check["checked"] > size:
                    return True
            elif "reason" in check and check["reason"] not in NOT_MEASURED_REASONS:
                return True
    return False


def evaluate(fixture, keys):
    record, pointer = fixture["record"], fixture["pointer"]
    if not all(valid_unicode_tree(value) for value in (record, pointer, keys)):
        return "invalid_unicode"
    if malformed(record):
        return "malformed"
    definition = record.get("definition", {})
    if not isinstance(pointer, dict) or not pin(pointer.get("sha256")):
        return "not_pinned"
    if any(name in definition and not pin(definition[name].get("sha256")) for name in ["population", "method", "observations", "permission"]):
        return "not_pinned"
    if sha(jcs(record)) != pointer["sha256"]:
        return "digest_mismatch"
    if "kid" not in record:
        return "key_not_named"
    matching = [key for key in keys["keys"] if key["kid"] == record["kid"]]
    if len(matching) != 1:
        return "key_unresolvable"
    signature = record.get("signature", "")
    if not re.fullmatch(r"ed25519:[A-Za-z0-9+/]{86}==", signature):
        return "signature_invalid"
    try:
        key = matching[0]
        public = Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(key["x"] + "=" * (-len(key["x"]) % 4)))
        public.verify(base64.b64decode(signature[8:], validate=True), jcs({k: v for k, v in record.items() if k != "signature"}).encode())
    except (InvalidSignature, ValueError, KeyError):
        return "signature_invalid"

    v2_plus = record["profile"] in [DRAFT2, DRAFT3]
    v3 = record["profile"] == DRAFT3
    if not all(name in definition for name in ["probe_level", "unit", "as_of", "terms_source"]) or not integer(definition.get("population", {}).get("size")):
        return "definition_incomplete"
    checks = table_for(record["profile"])
    if any(not checks.get(check["id"], {}).get("defined") for check in record["checks"]) or any(check["id"] not in checks for check in record["not_measured"]):
        return "definition_missing"
    http_checks = [check for check in record["checks"] if checks[check["id"]].get("http")]
    if http_checks and not all(name in definition for name in ["method", "observations"]):
        return "definition_incomplete"
    if http_checks and definition["unit"] != "resource":
        return "definition_mismatch"
    if v2_plus and definition["terms_source"] == "mixed" and "observations" not in definition:
        return "definition_incomplete"
    if v3 and any(checks[check["id"]].get("terms") for check in record["checks"]) and definition["terms_source"] in ["none", "unobserved"]:
        return "terms_unavailable"

    if any(check["level"] != checks[check["id"]]["level"] for check in record["checks"] + record["not_measured"]):
        return "level_mismatch"
    if v3 and any(check["checked"] == 0 for check in record["checks"]):
        return "zero_checked_in_results"
    if v3 and len(record["checks"]) + len(record["not_measured"]) != len(checks):
        return "incomplete_check_accounting"
    if definition["probe_level"] != "permissioned" and any(check["level"] == "permissioned" for check in record["checks"]):
        return "result_above_probe_level"
    probed = [check for check in record["checks"] if "probes" in checks[check["id"]]]
    if any(definition["probe_level"] not in checks[check["id"]]["probes"] for check in probed):
        return "result_above_probe_level"
    return None


def main():
    keys = loads((ROOT.parent / "fixtures/key-set.json").read_bytes())
    results = []
    for directory in [ROOT.parent / "fixtures", ROOT.parent / "draft-2/fixtures", ROOT / "fixtures"]:
        for path in sorted(directory.glob("*.json")):
            if path.name == "key-set.json":
                continue
            fixture = loads(path.read_bytes())
            reason = evaluate(fixture, keys)
            actual = {"verdict": "valid"} if reason is None else {"verdict": "invalid", "reason": reason}
            assert actual == fixture["expect"], (str(path), actual, fixture["expect"])
            results.append({"file": path.name, "profile": fixture["record"]["profile"], **actual})
    print(json.dumps({"signed_fixtures": results, "total": len(results)}, separators=(",", ":")))


if __name__ == "__main__":
    main()
