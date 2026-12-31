import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("checker", Path(__file__).with_name("check-python.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
data = json.load(sys.stdin)
results = []
for case in data["cases"]:
    actual = m.evaluate(case["fixture"], case["keySet"])
    assert actual == case["expected"], (case["name"], actual)
    results.append({"name": case["name"], "result": actual or "valid"})
serialized = []
for case in data["direct"]:
    try:
        result = m.sha(m.jcs(case["value"]))
    except ValueError as e:
        assert str(e) == "invalid_unicode"
        result = "invalid_unicode"
    assert (result == "invalid_unicode") == case["invalid"]
    serialized.append({"name": case["name"], "result": result})
print(json.dumps({"results": results, "serialized": serialized}))
