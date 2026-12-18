#!/usr/bin/env python3
"""Separate offline implementation of the profile and HTTP method; no JS calls."""
import base64
import copy
import datetime
import hashlib
import json
import math
from pathlib import Path
import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

ROOT = Path(__file__).resolve().parent
OLD = "x402-measurement-profile/draft-1"
NEW = "x402-measurement-profile/draft-2"
METHOD = "x402-http-envelope/draft-2"
FIELDS = ("scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds")
CHECKS = {"x402.payto-nonzero": ("passive", True), "x402.replay-protection": ("permissioned", True),
          "x402.settle-idempotency": ("permissioned", True), "x402.payto-key-storage": ("permissioned", False)}
HTTP_CHECKS = {"x402.availability", "x402.challenge-correctness"}


def loads(value):
    def invalid_constant(value):
        raise ValueError("non-JSON number: " + value)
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


def only(value, fields):
    return isinstance(value, dict) and set(value) <= set(fields)


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value):
        return False
    try:
        datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True
    except ValueError:
        return False


def malformed(record):
    if not only(record, ["profile", "kid", "definition", "checks", "not_measured", "signature"]) or record.get("profile") not in [OLD, NEW]:
        return True
    for name in ["kid", "signature"]:
        if name in record and not isinstance(record[name], str):
            return True
    definition = record.get("definition", {})
    next_version = record["profile"] == NEW
    fields = ["probe_level", "unit", "population", "as_of", "terms_source"] + (["method", "observations"] if next_version else [])
    if not only(definition, fields):
        return True
    allowed = {"probe_level": ["listing", "unpaid_request", "paid_call", "chain_read", "permissioned"],
               "unit": ["host", "resource", "payment_option", "payment", "wallet"],
               "terms_source": ["header", "body", "both", "listing", "none", "mixed", "unobserved"] if next_version else ["payment_required", "listing", "none"]}
    if any(name in definition and definition[name] not in values for name, values in allowed.items()):
        return True
    if "as_of" in definition and not timestamp(definition["as_of"]):
        return True
    for name in ["population", "method", "observations"]:
        if name not in definition:
            continue
        reference = definition[name]
        if not only(reference, ["uri", "sha256"] + (["size"] if name == "population" else [])) or not isinstance(reference.get("uri"), str):
            return True
        if "size" in reference and not integer(reference["size"]):
            return True
    if not isinstance(record.get("checks"), list) or not isinstance(record.get("not_measured"), list):
        return True
    ids = set()
    for bucket in ["checks", "not_measured"]:
        for check in record[bucket]:
            if not only(check, ["id", "level"] + (["checked", "failed"] if bucket == "checks" else [])):
                return True
            if not isinstance(check.get("id"), str) or check.get("level") not in ["passive", "permissioned"] or check["id"] in ids:
                return True
            ids.add(check["id"])
            if bucket == "checks":
                if not integer(check.get("checked")) or not integer(check.get("failed")) or check["failed"] > check["checked"]:
                    return True
                size = definition.get("population", {}).get("size")
                if integer(size) and check["checked"] > size:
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
    if any(name in definition and not pin(definition[name].get("sha256")) for name in ["population", "method", "observations"]):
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
        public.verify(base64.b64decode(signature[8:], validate=True), jcs({name: value for name, value in record.items() if name != "signature"}).encode())
    except (InvalidSignature, ValueError, KeyError):
        return "signature_invalid"
    if not all(name in definition for name in ["probe_level", "unit", "as_of", "terms_source"]) or not integer(definition.get("population", {}).get("size")):
        return "definition_incomplete"
    checks = dict(CHECKS)
    if record["profile"] == NEW:
        checks.update({name: ("passive", True) for name in HTTP_CHECKS})
    if any(not checks.get(check["id"], (None, False))[1] for check in record["checks"]) or any(check["id"] not in checks for check in record["not_measured"]):
        return "definition_missing"
    http = [check for check in record["checks"] if record["profile"] == NEW and check["id"] in HTTP_CHECKS]
    if http and not all(name in definition for name in ["method", "observations"]):
        return "definition_incomplete"
    if http and definition["unit"] != "resource":
        return "definition_mismatch"
    if record["profile"] == NEW and definition["terms_source"] == "mixed" and "observations" not in definition:
        return "definition_incomplete"
    if any(check["level"] != checks[check["id"]][0] for check in record["checks"] + record["not_measured"]):
        return "level_mismatch"
    if definition["probe_level"] != "permissioned" and any(check["level"] == "permissioned" for check in record["checks"]):
        return "result_above_probe_level"
    if http and definition["probe_level"] != "unpaid_request":
        return "result_above_probe_level"
    return None


def readable(value):
    return isinstance(value, str) and bool(value.strip())


def read_terms(part, encoded):
    if not part["observed"]:
        return {"state": "unavailable"}
    value = part["value"]
    if value in [None, ""]:
        return {"state": "absent"}
    try:
        if encoded:
            value = re.sub(r"[\t\n\f\r ]", "", value)
            if not re.fullmatch(r"[A-Za-z0-9+/]*={0,2}", value) or ("=" in value and len(value) % 4):
                raise ValueError("invalid base64")
            value = base64.b64decode(value + "=" * (-len(value) % 4), validate=True).decode("utf-8")
        document = loads(value)
    except (ValueError, UnicodeError):
        return {"state": "unreadable"}
    if not isinstance(document, dict):
        return {"state": "field_issues", "issues": ["$"]}
    issues = []
    if document.get("x402Version") != 2 or isinstance(document.get("x402Version"), bool):
        issues.append("x402Version")
    if not isinstance(document.get("resource"), dict) or not readable(document["resource"].get("url")):
        issues.append("resource.url")
    options = document.get("accepts")
    if not isinstance(options, list) or not options:
        issues.append("accepts")
    else:
        for index, option in enumerate(options):
            for field in FIELDS:
                value = option.get(field) if isinstance(option, dict) else None
                if field == "maxTimeoutSeconds":
                    valid = not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value) and value >= 0
                elif field == "amount":
                    valid = isinstance(value, str) and re.fullmatch(r"[0-9]+", value) is not None
                else:
                    valid = readable(value)
                if not valid:
                    issues.append(f"accepts[{index}].{field}")
    if issues:
        return {"state": "field_issues", "issues": issues}
    return {"state": "core_readable", "terms": {"x402Version": 2, "resource_url": document["resource"]["url"],
            "accepts": [{field: option[field] for field in FIELDS} for option in options]}}


def observe(capture, method):
    if not isinstance(capture, dict) or not readable(capture.get("url")) or capture.get("outcome") not in ["response", "no_response", "unavailable"]:
        raise ValueError("invalid capture")
    status, outcome = capture.get("status"), capture["outcome"]
    if outcome == "response":
        if not integer(status) or not 100 <= status <= 599:
            raise ValueError("invalid HTTP status")
    elif status is not None:
        raise ValueError("no response with status")
    if outcome == "no_response" and capture.get("error") not in ["timeout", "dns", "tls", "connection"]:
        raise ValueError("missing transport error")
    for name in ["header", "body"]:
        part = capture.get(name)
        if not isinstance(part, dict) or type(part.get("observed")) is not bool or "value" not in part or not (part["value"] is None or isinstance(part["value"], str)):
            raise ValueError("invalid location")
        if not part["observed"] and part["value"] is not None:
            raise ValueError("unobserved bytes")
        if outcome != "response" and (part["observed"] or part["value"] is not None):
            raise ValueError("fields without response")
    header, body = read_terms(capture["header"], True), read_terms(capture["body"], False)
    h, b = header["state"] == "core_readable", body["state"] == "core_readable"
    observed_h, observed_b = capture["header"]["observed"], capture["body"]["observed"]
    source = "both" if h and b else "header" if h else "body" if b else "unobserved" if not observed_h and not observed_b else "none"
    agreement = ("match" if header["terms"] == body["terms"] else "conflict") if h and b else "unobserved" if not observed_h or not observed_b else "not_comparable"
    def state(value, reason):
        return {"state": value, "reason": reason}
    output = {"url": capture["url"], "status": status, "availability": state("not_measured", "definition_incomplete"),
              "challenge_correctness": state("not_measured", "definition_incomplete"), "terms_source": source, "terms_agreement": agreement,
              "inspected": {"header": observed_h, "body": observed_b}, "header": header, "body": body,
              "resource_url_matches_request": header["terms"]["resource_url"] == capture["url"] if h else None}
    if not isinstance(method, dict) or method.get("id") != METHOD:
        output["availability"]["reason"] = output["challenge_correctness"]["reason"] = "definition_missing"
        return output
    if method.get("request_method") != "GET" or not integer(method.get("timeout_ms")) or method["timeout_ms"] == 0 or method.get("redirects") != "manual" or type(method.get("retries")) is bool or method.get("retries") != 0:
        return output
    if outcome == "unavailable":
        output["availability"]["reason"] = output["challenge_correctness"]["reason"] = "capture_unavailable"
    elif outcome == "no_response":
        output["availability"] = state("fail", capture["error"])
        output["challenge_correctness"] = state("not_measured", "no_http_response")
    else:
        output["availability"] = state("pass", "http_response")
        if method.get("payment_expected") is not True:
            output["challenge_correctness"]["reason"] = "payment_not_expected" if method.get("payment_expected") is False else "definition_incomplete"
        elif status != 402:
            output["challenge_correctness"] = state("fail", "status_not_402")
        elif not observed_h:
            output["challenge_correctness"] = state("not_measured", "header_unavailable")
        else:
            output["challenge_correctness"] = state("pass", "canonical_header_core_readable") if h else state("fail", "header_" + header["state"])
    return output


def summarize(population, captures, method):
    if not isinstance(population, list) or any(not readable(url) for url in population) or len(set(population)) != len(population):
        raise ValueError("invalid population")
    by_url = {}
    for capture in captures:
        if capture["url"] not in population or capture["url"] in by_url:
            raise ValueError("duplicate or out-of-population capture")
        by_url[capture["url"]] = capture
    observations = [observe(by_url.get(url, {"url": url, "outcome": "unavailable", "status": None,
                    "header": {"observed": False, "value": None}, "body": {"observed": False, "value": None}}), method) for url in population]
    checks = []
    for name in ["availability", "challenge_correctness"]:
        checked = sum(row[name]["state"] != "not_measured" for row in observations)
        checks.append({"id": "x402." + name.replace("_", "-"), "level": "passive", "checked": checked,
                       "failed": sum(row[name]["state"] == "fail" for row in observations), "not_measured": len(population) - checked,
                       "coverage": "complete" if checked == len(population) and checked else "unmeasured" if not checked else "partial"})
    sources = {name: sum(row["terms_source"] == name for row in observations) for name in ["header", "body", "both", "none", "unobserved"]}
    present = [name for name, total in sources.items() if total]
    return {"schema": METHOD, "size": len(population), "checks": checks, "terms_source": present[0] if len(present) == 1 else "mixed" if present else "unobserved",
            "terms_source_counts": sources, "terms_conflicts": sum(row["terms_agreement"] == "conflict" for row in observations), "observations": observations}


def main():
    keys = loads((ROOT.parent / "fixtures/key-set.json").read_bytes())
    results = []
    for directory in [ROOT.parent / "fixtures", ROOT / "fixtures"]:
        for path in sorted(directory.glob("*.json")):
            if path.name == "key-set.json":
                continue
            fixture = loads(path.read_bytes())
            reason = evaluate(fixture, keys)
            actual = {"verdict": "valid"} if reason is None else {"verdict": "invalid", "reason": reason}
            assert actual == fixture["expect"], (path.name, actual, fixture["expect"])
            results.append({"file": path.name, "profile": fixture["record"]["profile"], **actual})
    rows = []
    for case in loads((ROOT / "cases.json").read_bytes()):
        observed = observe(case["capture"], case["method"])
        actual = {name: observed[name]["state"] if name in ["availability", "challenge_correctness"] else observed[name] for name in case["expect"]}
        assert actual == case["expect"], (case["name"], actual)
        rows.append({"name": case["name"], "observation": observed})
    raw = {name: (ROOT / (name + ".json")).read_bytes() for name in ["population", "method", "observations"]}
    fixture = loads((ROOT / "fixtures/pass-http-partial.json").read_bytes())
    assert all(sha(data) == fixture["record"]["definition"][name]["sha256"] for name, data in raw.items())
    summary = summarize(*[loads(raw[name]) for name in ["population", "observations", "method"]])
    assert summary["checks"][0]["checked"] == 3 and summary["checks"][0]["failed"] == 1
    assert summary["checks"][1]["checked"] == 2 and summary["checks"][1]["failed"] == 1
    assert sha(raw["observations"] + b" ") != fixture["record"]["definition"]["observations"]["sha256"]
    altered = copy.deepcopy(fixture)
    altered["record"]["checks"][1]["failed"] = 0
    del altered["record"]["signature"]
    private = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(("x402 measurement profile test key " + altered["record"]["kid"]).encode()).digest())
    altered["record"]["signature"] = "ed25519:" + base64.b64encode(private.sign(jcs(altered["record"]).encode())).decode()
    altered["pointer"]["sha256"] = sha(jcs(altered["record"]))
    assert evaluate(altered, keys) is None
    assert altered["record"]["checks"][1]["failed"] != summary["checks"][1]["failed"]
    print(json.dumps({"signed_fixtures": results, "observation_cases": rows, "summary": summary,
                      "controls": {"source_byte_mutation": "rejected", "resigned_false_count": "rejected", "original_preserved": sha(raw["observations"]) == fixture["record"]["definition"]["observations"]["sha256"]}}, separators=(",", ":")))


if __name__ == "__main__":
    main()
