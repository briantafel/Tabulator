"""What the ewg-1 workflow already holds in the archive, so nothing is pulled or scored twice.

    held.py fetch --store S --out DIR [--stamp X]       the CSVs of a finished extract (the newest, or stamp X); refused unless
                                                       it was built from the committed lists.json and ewg-1.json
    held.py score-state --store S                      exit 0 = a result is saved, exit 3 = not started; started without a result = refused
    held.py check-minimums counts.txt                  refuse before the run starts if a near-lead minimum is not met
    held.py start-score --store S --stamp X            the one-time "score started" marker, written before computing
    held.py save-result --store S result.json          save the one result; an existing one is never overwritten"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "issued"))
from r2 import Store  # noqa: E402

PREFIX = "elevwater/ewg-1/"
FILES = ("readings.csv", "lines.csv", "guard.csv", "climo.csv", "_done.json")
RESULT = PREFIX + "result/result.json"
STARTED = PREFIX + "result/started.json"
NONE_HELD = 3


class Refused(SystemExit):
    pass


def sha256(path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check_built_from(info: dict, lists: Path, rules: Path):
    """The extract was made from the committed lists (pairs and boards) and rules."""
    differs = [f.name for k, f in (("lists_sha256", lists), ("rules_sha256", rules)) if info.get(k) != sha256(f)]
    if differs:
        raise Refused(f"this extract was not built from the committed {' and '.join(differs)}; run mode=extract again")


def check_minimums(path):
    text = Path(path).read_text()
    short = {w: c["short"] for w, c in json.JSONDecoder().raw_decode(text[text.index("{"):])[0]["near"].items() if c["short"]}
    if short:
        raise Refused(f"a minimum is not met, so the run is not started and no gain is computed: {json.dumps(short)}")


def score_state(store: Store) -> int:
    have = store.list(PREFIX + "result/")
    if RESULT in have:
        print(f"result already saved at {RESULT}")
        return 0
    if STARTED in have:
        raise Refused(f"a scoring run was already started ({STARTED}) and saved no result; a second run is not allowed. "
                      "Stop: forecasting and Brian decide, from the first run's log")
    return NONE_HELD


def fetch(store: Store, out: Path, stamp: str | None = None, lists: Path = HERE / "lists.json", rules: Path = HERE / "ewg-1.json") -> str:
    top = PREFIX + "extract/"
    done = {k[len(top):].split("/")[0]: k for k in store.list(top) if k.endswith("/_done.json")}
    if not done:
        raise Refused("no finished extract is saved: run mode=extract first")
    if stamp and stamp not in done:
        raise Refused(f"no finished extract with data stamp {stamp}")
    if not stamp:
        with tempfile.TemporaryDirectory() as d:
            at = {s: json.loads(store.get(k, Path(d) / s).read_text())["at"] for s, k in done.items()}
        stamp = max(at, key=lambda s: (at[s], s))
    for name in FILES:
        store.get(f"{top}{stamp}/{name}", Path(out) / name)
    info = json.loads((Path(out) / "_done.json").read_text())
    check_built_from(info, lists, rules)
    print(f"data stamp {stamp} (built {info['at']}; {len(done)} saved); reused, nothing pulled from any source")
    return stamp


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["fetch", "score-state", "check-minimums", "start-score", "save-result"])
    ap.add_argument("files", nargs="*")
    ap.add_argument("--store")
    ap.add_argument("--out")
    ap.add_argument("--stamp")
    a = ap.parse_args(argv)
    if a.what == "check-minimums":
        check_minimums(a.files[0])
        return 0
    store = Store(a.store)
    if a.what == "fetch":
        fetch(store, Path(a.out), a.stamp)
    elif a.what == "score-state":
        return score_state(store)
    elif a.what == "start-score":
        with tempfile.TemporaryDirectory() as d:
            (p := Path(d) / "started.json").write_text(json.dumps({"stamp": a.stamp, "run": os.environ.get("GITHUB_RUN_ID")}))
            store.put_new(STARTED, p)          # fails if it exists: only one run can ever get past this line
        print(f"score started: marker written at {STARTED}")
    else:
        store.put_new(RESULT, Path(a.files[0]))
        print(f"result saved at {RESULT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
