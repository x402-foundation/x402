#!/usr/bin/env python3
"""Separate offline implementation of the carrier observations; no JS calls.

Record validation, capture validation, the availability check and the header core
projection come from the unmodified draft-2 Python checker, imported by path.
"""
import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("draft2_checker", ROOT.parent / "draft-2" / "check-python.py")
draft2 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(draft2)

METHOD = "x402-http-carriers/draft-1"
NETWORK_MAP = "network-map/v1"
ENVELOPE = "x402-http-envelope/draft-2"
U = "unmeasured"
SOURCES = ["both", "header", "body", "unobserved"]
DEFINITION_FAULTS = ["network_map_undeclared", "network_map_pin_malformed"]
CARRIER_FIELDS = ["header_state", "body_state", "terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint", "body_sha256"]
COMPARED = ["terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint"]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def pin(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def filled(value):
    return isinstance(value, str) and len(value) > 0


def lower(value):
    return re.sub("[A-Z]", lambda match: match.group().lower(), value)


def origin(url):
    match = re.match(r"[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*", url)
    return lower(match.group()) if match else url


def route(url):
    """A route is the origin plus the path as written, without query or fragment."""
    match = re.match(r"[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*", url)
    head = lower(match.group()) if match else ""
    return head + re.split(r"[?#]", url[len(match.group()) if match else 0:])[0]


def state(value, reason):
    return {"state": value, "reason": reason}


def number(value):
    try:
        return float(value)
    except OverflowError:
        return float("inf") if value > 0 else float("-inf")


def same_json(a, b):
    """JSON value equality: member order and whitespace do not count, types do."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return number(a) == number(b)
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same_json(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(same_json(a[key], b[key]) for key in a)
    return a is None and b is None


def read_carrier(part, location):
    """A carrier is a JSON object with a nonempty accepts[]. Parsing as JSON is not enough."""
    if not part["observed"]:
        return {"state": U, "reason": location + "_unobserved"}
    text = part["value"]
    if text in (None, ""):
        return {"state": "absent"}
    header = location == "header"
    if header:
        compact = re.sub(r"[\t\n\f\r ]", "", text)
        try:
            if not re.fullmatch(r"[A-Za-z0-9+/]*={0,2}", compact) or ("=" in compact and len(compact) % 4):
                raise ValueError("invalid base64")
            raw = base64.b64decode(compact + "=" * (-len(compact) % 4), validate=True)
        except ValueError:
            return {"state": "malformed", "reason": "header_not_base64"}
        try:
            text = raw.decode("utf-8")
        except UnicodeError:
            return {"state": "malformed", "reason": "header_not_utf8"}
    try:
        document = draft2.loads(text)
    except ValueError:
        return {"state": "malformed", "reason": "header_not_json"} if header else {"state": "not_json"}
    if not isinstance(document, dict) or not isinstance(document.get("accepts"), list) or not document["accepts"]:
        return {"state": "malformed", "reason": "header_not_challenge"} if header else {"state": "not_challenge"}
    declared = document.get("x402Version")
    numeric = not isinstance(declared, bool) and isinstance(declared, (int, float))
    version = "1" if numeric and declared == 1 else "2" if numeric and declared == 2 else "unknown"
    return {"state": "challenge", "text": text, "document": document, "version": version}


def read_network_map(method, data):
    """Resolve the declared map against the supplied bytes. Never follows the URI."""
    declared = method.get("network_map") if isinstance(method, dict) else None
    # Absence and a malformed pin are different faults; both leave the definition incomplete.
    if declared is None:
        return {"state": U, "reason": "network_map_undeclared"}
    if not isinstance(declared, dict) or not isinstance(declared.get("uri"), str) or not pin(declared.get("sha256")):
        return {"state": U, "reason": "network_map_pin_malformed"}
    if data is None:
        return {"state": U, "reason": "network_map_unavailable"}
    if sha(data) != declared["sha256"]:
        return {"state": U, "reason": "network_map_digest_mismatch"}
    try:
        document = draft2.loads(data.decode("utf-8"))
        if not isinstance(document, dict) or document.get("version") != NETWORK_MAP or not isinstance(document.get("map"), dict):
            raise ValueError("unsupported")
        table = {}
        for name, entry in document["map"].items():
            if not isinstance(entry, dict) or not filled(entry.get("caip2")):
                raise ValueError("unsupported")
            table[name] = entry["caip2"]
        return {"state": "verified", "version": NETWORK_MAP, "sha256": declared["sha256"], "table": table}
    except (ValueError, UnicodeError):
        return {"state": U, "reason": "network_map_unsupported"}


def offer_keys(document, table):
    """Offer key under network-map/v1: (payTo lowercased, amount, asset lowercased, network via the map)."""
    keys = set()
    for option in document["accepts"]:
        if not isinstance(option, dict):
            return None
        amount = option.get("amount") if isinstance(option.get("amount"), str) else option.get("maxAmountRequired")
        parts = [option.get("payTo"), amount, option.get("asset"), option.get("network")]
        if not all(filled(part) for part in parts):
            return None
        keys.add((lower(parts[0]), amount, lower(parts[2]), table.get(parts[3], parts[3])))
    return keys


def agreement(header, body, network_map):
    """The ladder, in order. Each response stops at the first rung it reaches."""
    if header["text"] == body["text"]:
        return {"terms_agree": "bytes"}
    if same_json(header["document"], body["document"]):
        return {"terms_agree": "json"}
    if network_map["state"] != "verified":
        return {"terms_agree": U, "reason": network_map["reason"]}
    h = offer_keys(header["document"], network_map["table"])
    b = offer_keys(body["document"], network_map["table"])
    # From here on the verified map has been applied to the pair, whatever the outcome.
    applied = network_map["sha256"]
    if h is None or b is None:
        return {"terms_agree": U, "reason": "offer_key_unreadable", "network_map_sha256": applied}
    if h == b:
        return {"terms_agree": "offer", "network_map_sha256": applied}
    shared = h & b
    relation = "disjoint" if not shared else "header_superset" if shared == b else "header_subset" if shared == h else "partial_overlap"
    return {"terms_agree": "differ", "network_map_sha256": applied, "carrier_mismatch": relation}


def verdict(header, body, output, envelope):
    """The verdict of every header state x body state, for a 402 where payment is expected."""
    if header["state"] == U:
        return state("not_measured", "header_unavailable")
    if header["state"] == "malformed":
        return state("fail", header["reason"])
    if header["state"] == "challenge":
        if envelope["header"]["state"] != "core_readable":
            return state("fail", "header_field_issues")
        if body["state"] == "challenge" and output["terms_agree"] == U:
            return state("not_measured", output["unmeasured"]["terms_agree"])
        if output["carriers_disjoint"] is True:
            return state("not_measured", "carriers_disjoint")
        return state("pass", "canonical_header_core_readable")
    if body["state"] == U:
        return state("not_measured", "body_unobserved")
    if body["state"] != "challenge":
        return state("not_measured", "no_challenge_document")
    if body["version"] == "2":
        return state("fail", "header_absent")
    return state("not_measured", "v1_body_carrier" if body["version"] == "1" else "version_unknown")


def observe(capture, method, map_bytes=None):
    known = isinstance(method, dict) and method.get("id") == METHOD
    delegated = {**method, "id": ENVELOPE if known else "not:" + str(method.get("id"))} if isinstance(method, dict) else method
    envelope = draft2.observe(capture, delegated)
    network_map = read_network_map(method, map_bytes)
    output = {"url": capture["url"], "status": capture["status"], "availability": envelope["availability"],
              "challenge_correctness": envelope["challenge_correctness"], "terms_source": "unobserved", "document_source": "unobserved",
              "header_state": U, "header_reason": None, "body_state": U, "terms_present": U, "terms_agree": U, "carrier_mismatch": U,
              "carriers_disjoint": U, "carrier_versions": U + "/" + U, "body_sha256": U, "network_map_sha256": None, "unmeasured": {}}
    complete = known and network_map.get("reason") not in DEFINITION_FAULTS
    if known and not complete:
        output["availability"] = state("not_measured", "definition_incomplete")
        output["challenge_correctness"] = state("not_measured", "definition_incomplete")
    if capture["outcome"] != "response":
        for field in CARRIER_FIELDS:
            output["unmeasured"][field] = "no_http_response" if capture["outcome"] == "no_response" else "capture_unavailable"
        return output
    header, body = read_carrier(capture["header"], "header"), read_carrier(capture["body"], "body")
    from_header, from_body = header["state"] == "challenge", body["state"] == "challenge"
    saw_header, saw_body = capture["header"]["observed"], capture["body"]["observed"]
    output["terms_source"] = ("both" if from_header and from_body else "header" if from_header else "body" if from_body
                              else "unobserved" if not saw_header and not saw_body else "none")
    if capture["status"] != 402:
        # Outside the 402 population: carrier fields do not apply, which is not the same as unmeasured.
        for field in CARRIER_FIELDS + ["document_source", "carrier_versions"]:
            output[field] = None
        return output
    output["document_source"] = "both" if saw_header and saw_body else "header" if saw_header else "body" if saw_body else "unobserved"
    output["header_state"] = header["state"]
    output["header_reason"] = header["reason"] if header["state"] == "malformed" else None
    output["body_state"] = body["state"]
    if not saw_header:
        output["unmeasured"]["header_state"] = "header_unobserved"
    if not saw_body:
        output["unmeasured"]["body_state"] = output["unmeasured"]["body_sha256"] = "body_unobserved"

    def side(carrier):
        return carrier["version"] if carrier["state"] == "challenge" else U if carrier["state"] == U else "none"
    output["carrier_versions"] = side(header) + "/" + side(body)
    if saw_body:
        try:
            output["body_sha256"] = None if body["state"] == "absent" else sha(capture["body"]["value"].encode("utf-8"))
        except UnicodeError:
            raise ValueError("invalid_unicode")
    if not saw_header or not saw_body:
        # A location that was not read never becomes `none`, `null` or `false`.
        for field in COMPARED:
            output["unmeasured"][field] = "body_unobserved" if saw_header else "header_unobserved"
    else:
        output["terms_present"] = "both" if from_header and from_body else "header_only" if from_header else "body_only" if from_body else "none"
        output["carrier_mismatch"] = output["carriers_disjoint"] = None
        if output["terms_present"] == "none":
            output["terms_agree"] = None
        elif output["terms_present"] != "both":
            output["terms_agree"] = "one_sided"
        else:
            found = agreement(header, body, network_map)
            output["terms_agree"] = found["terms_agree"]
            # None only when no verified map was applied to the pair (section 4).
            if found.get("network_map_sha256"):
                output["network_map_sha256"] = found["network_map_sha256"]
            if found["terms_agree"] == U:
                output["carrier_mismatch"] = output["carriers_disjoint"] = U
                for field in COMPARED[1:]:
                    output["unmeasured"][field] = found["reason"]
                if found["reason"].startswith("network_map_"):
                    output["network_map_sha256"] = U
                    output["unmeasured"]["network_map_sha256"] = found["reason"]
            else:
                output["carrier_mismatch"] = found.get("carrier_mismatch")
                output["carriers_disjoint"] = found.get("carrier_mismatch") == "disjoint"
    if complete and envelope["availability"]["state"] == "pass" and method.get("payment_expected") is True:
        output["challenge_correctness"] = verdict(header, body, output, envelope)
    return output


def label(value):
    return "null" if value is None else "true" if value is True else "false" if value is False else str(value)


def tally(rows, field, keys=()):
    totals = {key: 0 for key in keys}
    for row in rows:
        totals[label(row[field])] = totals.get(label(row[field]), 0) + 1
    return totals


def summarize(population, captures, method, map_bytes=None):
    if not isinstance(population, list) or any(not filled(url) for url in population) or len(set(population)) != len(population):
        raise ValueError("invalid population")
    by_url = {}
    for capture in captures:
        if capture["url"] not in population or capture["url"] in by_url:
            raise ValueError("duplicate or out-of-population capture")
        by_url[capture["url"]] = capture
    observations = [observe(by_url.get(url, {"url": url, "outcome": "unavailable", "status": None,
                    "header": {"observed": False, "value": None}, "body": {"observed": False, "value": None}}), method, map_bytes) for url in population]
    checks = []
    for name in ["availability", "challenge_correctness"]:
        checked = sum(row[name]["state"] != "not_measured" for row in observations)
        checks.append({"id": "x402." + name.replace("_", "-"), "level": "passive", "checked": checked,
                       "failed": sum(row[name]["state"] == "fail" for row in observations), "not_measured": len(population) - checked,
                       "coverage": "complete" if checked == len(population) and checked else "unmeasured" if not checked else "partial"})
    sources = tally(observations, "terms_source", ["header", "body", "both", "none", "unobserved"])
    present = [name for name, total in sources.items() if total]
    answered = [row for row in observations if row["status"] == 402]
    by_source = {}
    for source in SOURCES:
        rows = [row for row in answered if row["document_source"] == source]
        by_source[source] = {
            "responses": len(rows),
            "terms_present": tally(rows, "terms_present", ["both", "header_only", "body_only", "none", U]),
            "header_state": tally(rows, "header_state", ["challenge", "malformed", "absent", U]),
            "body_state": tally(rows, "body_state", ["challenge", "not_challenge", "not_json", "absent", U]),
            "terms_agree": tally(rows, "terms_agree", ["bytes", "json", "offer", "differ", "one_sided", "null", U]),
            "carrier_mismatch": tally(rows, "carrier_mismatch", ["header_superset", "header_subset", "disjoint", "partial_overlap", "null", U]),
            "carriers_disjoint": tally(rows, "carriers_disjoint", ["true", "false", "null", U]),
            "carrier_versions": tally(rows, "carrier_versions"),
        }
    bodies = {}
    for row in answered:
        if not pin(row["body_sha256"]):
            continue
        entry = bodies.setdefault(row["body_sha256"], {"sha256": row["body_sha256"], "bytes": len(by_url[row["url"]]["body"]["value"].encode("utf-8")),
                                                       "count": 0, "origins": set()})
        entry["count"] += 1
        entry["origins"].add(origin(row["url"]))
    duplicates = sorted(({**entry, "origins": len(entry["origins"])} for entry in bodies.values() if entry["count"] > 1),
                        key=lambda entry: (-entry["count"], entry["sha256"]))
    # Distinct routes, not rows: a route is observed if any of its rows read the header,
    # and present if any row that read it found a value (challenge or malformed).
    routes = {}
    for row in answered:
        entry = routes.setdefault(route(row["url"]), {"origin": origin(row["url"]), "observed": False, "present": False})
        if row["header_state"] != U:
            entry["observed"] = True
            entry["present"] = entry["present"] or row["header_state"] != "absent"
    hosts = {}
    for path in routes.values():
        entry = hosts.setdefault(path["origin"], {"origin": path["origin"], "header_present_paths": 0, "paths_observed": 0, "paths_unobserved": 0})
        if not path["observed"]:
            entry["paths_unobserved"] += 1
        else:
            entry["paths_observed"] += 1
            entry["header_present_paths"] += path["present"]
    network_map = read_network_map(method, map_bytes)
    return {"schema": METHOD, "size": len(population), "checks": checks,
            "terms_source": present[0] if len(present) == 1 else "mixed" if present else "unobserved", "terms_source_counts": sources,
            "network_map": ({"state": "verified", "version": network_map["version"], "sha256": network_map["sha256"]}
                            if network_map["state"] == "verified" else {"state": U, "reason": network_map["reason"]}),
            "answered_402": len(answered), "by_document_source": by_source, "body_duplicates": duplicates,
            "header_presence": [hosts[name] for name in sorted(hosts)], "observations": observations}


def without(value, key):
    return {name: item for name, item in value.items() if name != key}


def stated(observation, expect):
    """The observed value of each member a vector states."""
    read = {"availability": observation["availability"]["state"], "challenge_correctness": observation["challenge_correctness"]["state"],
            "challenge_reason": observation["challenge_correctness"]["reason"]}
    return {name: read[name] if name in read else observation[name] for name in expect}


def main():
    raw = {name: (ROOT / (name + ".json")).read_bytes() for name in ["population", "method", "observations", "network-map", "cases"]}
    population, method, vectors, cases = (draft2.loads(raw[name]) for name in ["population", "method", "observations", "cases"])
    map_bytes = raw["network-map"]
    keys = draft2.loads((ROOT.parent / "fixtures/key-set.json").read_bytes())
    fixture = draft2.loads((ROOT / "fixtures/pass-carriers.json").read_bytes())
    reason = draft2.evaluate(fixture, keys)
    assert reason is None and fixture["expect"] == {"verdict": "valid"}, reason
    definition = fixture["record"]["definition"]
    assert all(sha(raw[name]) == definition[name]["sha256"] for name in ["population", "method", "observations"])
    assert sha(map_bytes) == method["network_map"]["sha256"]
    vector_rows = []
    for vector in vectors:
        observed = observe(vector, method, map_bytes)
        assert stated(observed, vector["expect"]) == vector["expect"], (vector["name"], stated(observed, vector["expect"]))
        vector_rows.append({"name": vector["name"], "observation": observed})
    case_rows = []
    for case in cases:
        supplied = case["network_map"]
        data = (supplied["text"].encode("utf-8") if isinstance(supplied, dict)
                else {"supplied": map_bytes, "missing": None, "altered": map_bytes + b" "}[supplied])
        observed = observe(case["capture"], case["method"], data)
        assert stated(observed, case["expect"]) == case["expect"], (case["name"], stated(observed, case["expect"]))
        case_rows.append({"name": case["name"], "observation": observed})
    summary = summarize(population, vectors, method, map_bytes)
    counts = {check["id"]: (check["checked"], check["failed"]) for check in fixture["record"]["checks"]}
    assert all(counts[check["id"]] == (check["checked"], check["failed"]) for check in summary["checks"])
    assert summary["terms_source"] == definition["terms_source"] and len(population) == definition["population"]["size"]
    # The vectors that state digests, and the duplicate count of the 57-byte body over two origins.
    assert [v["name"] for v in vectors if "body_sha256" in v["expect"]] == ["error-body-57-first-origin", "error-body-57-second-origin"]
    assert {"sha256": "491589a05200b26feeb26168097fd874ac4de8cb7c8f01750325cc5e92d7e1d7", "bytes": 57, "count": 2, "origins": 2} in summary["body_duplicates"]
    assert [v["expect"]["network_map_sha256"] for v in vectors if "network_map_sha256" in v["expect"]] == [sha(map_bytes)]
    # One route asked with three query strings counts once; present because one row read the header with a value.
    assert {"origin": "https://query.example", "header_present_paths": 1, "paths_observed": 1, "paths_unobserved": 0} in summary["header_presence"]
    rows = [v for v in vectors if v["url"].startswith("https://query.example/item?")]

    def host(captures):
        return summarize([c["url"] for c in captures], captures, method, map_bytes)["header_presence"]
    assert len(rows) == 3 and host(rows[::-1]) == host(rows)
    assert host(rows[1:]) == [{"origin": "https://query.example", "header_present_paths": 0, "paths_observed": 1, "paths_unobserved": 0}]
    assert host(rows[2:]) == [{"origin": "https://query.example", "header_present_paths": 0, "paths_observed": 0, "paths_unobserved": 1}]
    pins = {"absent": without(method, "network_map"), "null": {**method, "network_map": None},
            "uppercase": {**method, "network_map": {**method["network_map"], "sha256": method["network_map"]["sha256"].upper()}},
            "short": {**method, "network_map": {**method["network_map"], "sha256": method["network_map"]["sha256"][:63]}},
            "no_uri": {**method, "network_map": {"sha256": method["network_map"]["sha256"]}}}
    assert {name: read_network_map(m, map_bytes)["reason"] for name, m in pins.items()} == {
        "absent": "network_map_undeclared", "null": "network_map_undeclared", "uppercase": "network_map_pin_malformed",
        "short": "network_map_pin_malformed", "no_uri": "network_map_pin_malformed"}
    without_map = summarize(population, vectors, method, None)
    assert without_map["network_map"] == {"state": U, "reason": "network_map_unavailable"}
    # Not captured must never read as `none`, `null` or `false`.
    for row in summary["observations"] + without_map["observations"]:
        for field, why in row["unmeasured"].items():
            assert row[field] == U and filled(why), (row["url"], field)
        assert all(row[field] != U or field in row["unmeasured"] for field in CARRIER_FIELDS), row["url"]
    print(json.dumps({"signed_fixture": {"file": "pass-carriers.json", "profile": fixture["record"]["profile"], "verdict": "valid"},
                      "vectors": vector_rows, "cases": case_rows, "summary": summary,
                      "controls": {"vector_file_pinned_in_record": sha(raw["observations"]) == definition["observations"]["sha256"],
                                   "source_byte_mutation": "rejected" if sha(raw["observations"] + b" ") != definition["observations"]["sha256"] else "accepted",
                                   "map_byte_mutation": "rejected" if sha(map_bytes + b" ") != method["network_map"]["sha256"] else "accepted",
                                   "challenge_checked_without_map": without_map["checks"][1]["checked"]}}, separators=(",", ":")))


if __name__ == "__main__":
    main()
