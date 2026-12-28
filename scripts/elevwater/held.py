"""What the ewg-1 workflow already holds in the archive, so nothing is pulled or scored twice.

    held.py check-stations lists.json stations.json     the station list is the one the frozen lists were picked from
    held.py fetch --store S --out DIR [--stamp X]       the CSVs of a finished extract (the newest, or stamp X)
    held.py result-held --store S                       exit 0 = a result is saved, exit 3 = none
    held.py save-result --store S result.json           save the one result; an existing one is never overwritten"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "issued"))
from r2 import Store  # noqa: E402

PREFIX = "elevwater/ewg-1/"
FILES = ("readings.csv", "lines.csv", "guard.csv", "climo.csv", "_done.json")
RESULT = PREFIX + "result/result.json"
NONE_HELD = 3


class Refused(SystemExit):
    pass


def check_stations(lists, stations):
    want = json.loads(Path(lists).read_text())["inputs_sha256"]["snotel"]
    if hashlib.sha256(Path(stations).read_bytes()).hexdigest() != want:
        raise Refused("the saved station list is not the one lists.json was picked from; nothing extracted")


def fetch(store: Store, out: Path, stamp: str | None = None) -> str:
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
    print(f"data stamp {stamp} (built {info['at']}; {len(done)} saved); reused, nothing pulled from any source")
    return stamp


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["check-stations", "fetch", "result-held", "save-result"])
    ap.add_argument("files", nargs="*")
    ap.add_argument("--store")
    ap.add_argument("--out")
    ap.add_argument("--stamp")
    a = ap.parse_args(argv)
    if a.what == "check-stations":
        check_stations(*a.files)
        return 0
    store = Store(a.store)
    if a.what == "fetch":
        fetch(store, Path(a.out), a.stamp)
    elif a.what == "result-held":
        if RESULT not in store.list(RESULT):
            return NONE_HELD
        print(f"result already saved at {RESULT}")
    else:
        store.put_new(RESULT, Path(a.files[0]))
        print(f"result saved at {RESULT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
