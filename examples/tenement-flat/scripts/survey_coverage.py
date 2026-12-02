"""Check that every value of the phone survey (survey.json, centimetres) is in measurements.json
(metres) or in its `unresolved` section, and print where each one went.

    python3 examples/tenement-flat/scripts/survey_coverage.py <survey.json> [examples/tenement-flat/measurements.json]

survey.json was deleted when measurements.json replaced it; recover it from the commit before
the one that deleted it:
    git show "$(git log --format=%h --diff-filter=D -1 -- data/survey.json)^:data/survey.json" > /tmp/survey.json
"""
import json, os, re, sys


def flatten(d, prefix=""):
    for k, v in d.items():
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            yield from flatten(v, key + ".")
        else:
            yield key, v


def noted(obj, path=""):
    """Every object with a note, and its path."""
    if isinstance(obj, dict):
        if isinstance(obj.get("note"), str):
            yield path, obj
        for k, v in obj.items():
            yield from noted(v, f"{path}.{k}" if path else k)
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            yield from noted(v, f"{path}[{i}]")


def locate(key, raw, m):
    openings = {o["id"]: o for o in m["openings"]}
    if key == "savedAt":
        return "sources.tape.date" if m["sources"]["tape"].get("date") == raw else None
    if key in m.get("unresolved", {}):
        return "unresolved" if m["unresolved"][key] == raw else None
    if key.startswith("windows."):
        room = key.split(".", 1)[1]
        ids = [i for i in openings if re.fullmatch(rf"{room}\.w\d+", i)]
        return f"openings {', '.join(ids)}" if len(ids) == raw else None
    w = re.fullmatch(r"(\w+\.w\d+)\.(width|height|sill)", key)
    if w:
        o = openings.get(w[1])
        v = (o or {}).get(w[2], {}).get("value")
        return f"openings[{w[1]}].{w[2]}" if v is not None and abs(v - raw / 100) < 1e-9 else None
    k = re.fullmatch(r"(\w+\.w\d+)\.kind", key)
    if k:
        o = openings.get(k[1])
        return f"openings[{k[1]}].note" if o and f"'{raw}'" in o.get("note", "") else None
    for path, obj in noted(m):
        if re.search(rf"\bsurvey {re.escape(key)}\b", obj["note"]):
            v = obj.get("value", obj.get("prior"))
            if isinstance(raw, (int, float)) and v is not None and abs(v - raw / 100) < 1e-9:
                return path
    return None


def main():
    survey = json.load(open(sys.argv[1]))
    here = os.path.dirname(os.path.abspath(__file__))
    m = json.load(open(sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, "..", "measurements.json")))
    missing = 0
    for key, raw in flatten(survey):
        where = locate(key, raw, m)
        missing += where is None
        print(f"{'ok  ' if where else 'MISS'} {key:26} {str(raw):28} {where or ''}")
    print(f"\n{missing} of {sum(1 for _ in flatten(survey))} survey values missing")
    sys.exit(1 if missing else 0)


if __name__ == "__main__":
    main()
