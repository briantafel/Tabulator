#!/usr/bin/env python3
"""Runs the frozen any-snow check once. It holds no rule: the rules and the scorer are the files of the freezing commit.
Rules: claude/prereg-any-snow-2024-2026-12-29.md.

    copy-gauges --store S --out F                      once, before any other use of that winter: copies the gauge files the score will read and lists
                                                       their fingerprints. Files are copied and hashed as bytes; no reading is opened
    ready       --store S --frozen D --work W          every check that can be made before starting; downloads the copied gauge files, and those only
    pull-state  --store S                              prints yes if the model runs are already saved, no if not
    save-pull   --store S --work W                     saves the pulled model runs with their fingerprint (or fetches the pull already saved)
    start       --store S --run-id N                   writes the "started" marker. It must not exist yet
    finish      --store S --work W --run-id N          saves the result and prints it with any report note
S is s3://<bucket>, or a folder in tests.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from importlib.metadata import version
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "issued"))
from r2 import Store, fail  # noqa: E402

FREEZE = "cd36005a"
RULES_SHA = "83ffdf8d335071ef"           # scripts/trials/anysnow_2024.json; the full value is in GAUGES
VERSIONS = {"duckdb": "2.0.0", "numpy": "2.5.3", "pandas": "3.0.5", "pytz": "2025.2"}      # as in freeze run 52567931017
SOURCE = "archive/source=snotel/"
MONTHS = ("2024-02", "2024-03", "2024-04", "2024-05")
HOME = "trials/any-snow-2024/"
STARTED, RESULT, PULL, PULL_LIST = HOME + "started.json", HOME + "result.json", HOME + "pull/model-runs.parquet", HOME + "pull/fingerprint.json"
GAUGES = HERE / "anysnow_2024_gauges.json"
NEAR = 0.003


def sha(p) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def copy_gauges(store: Store, out: Path, work: Path) -> dict:
    keys = [k for m in MONTHS for k in store.list(f"{SOURCE}month={m}/") if k.endswith(".parquet")]
    if not keys:
        fail("the archive holds no gauge files for February to May 2024")
    have = set(store.list(HOME + "gauges/")); files = []
    for k in keys:
        to = HOME + "gauges/" + k[len("archive/"):]
        p = store.get(k, work / "a" / k)
        if to not in have:
            store.put_new(to, p)
        if sha(store.get(to, work / "b" / to)) != sha(p):
            fail(f"the copy {to} is not the archive file")
        files.append({"key": to, "bytes": p.stat().st_size, "sha256": sha(p)})
    extra = have - {f["key"] for f in files}
    if extra:
        fail(f"{len(extra)} files in the gauge copy are not in the archive")
    doc = {"_about": "The gauge files the any-snow check reads, copied byte for byte before the elevation work read that winter. No reading was opened.",
           "rules_sha256": sha(HERE / "anysnow_2024.json"), "files": files}
    out.write_text(json.dumps(doc, indent=1) + "\n")
    return doc


def not_started(store: Store) -> None:
    have = store.list(HOME)
    for k in (RESULT, STARTED):
        if k in have:
            fail(f"{k} exists: this check runs once. Forecasting, the verifier and Brian decide from the first run's log")


def ready(store: Store, frozen: Path, work: Path, installed=version) -> None:
    not_started(store)
    doc = json.loads(GAUGES.read_text()); t = frozen / "scripts/trials"
    if not doc["rules_sha256"].startswith(RULES_SHA) or sha(t / "anysnow_2024.json") != doc["rules_sha256"]:
        fail("the rules file is not the frozen one (83ffdf8d...)")
    for f, want in json.loads((t / "anysnow_2024.json").read_text())["pinned"].items():
        if sha(frozen / f) != want:
            fail(f"{f} is not the frozen file")
    for p, want in VERSIONS.items():
        if installed(p) != want:
            fail(f"{p} is {installed(p)}, the freeze used {want}")
    want = {f["key"]: f for f in doc["files"]}
    have = set(store.list(HOME + "gauges/"))
    if have != set(want):
        fail(f"the gauge copy holds {len(have)} files, the pinned list {len(want)}")
    if (work / "gauges").exists():
        fail("the work folder already holds gauge files")
    for k, f in want.items():
        p = store.get(k, work / "gauges" / k[len(HOME + "gauges/"):])
        if p.stat().st_size != f["bytes"] or sha(p) != f["sha256"]:
            fail(f"{k} is not the pinned gauge file")
    print(f"ready: rules, {len(VERSIONS)} package versions and {len(want)} gauge files match; not started before")


def save_pull(store: Store, work: Path) -> None:
    """One pull counts. If one is saved it is used again; otherwise the new one is saved before anything reads it."""
    have = store.list(HOME + "pull/"); d = work / "pull"; new = sorted(d.rglob("*.parquet")) if d.exists() else []
    if PULL_LIST in have:
        if new:
            fail("a pull is already saved; a second one is not used")
        p = store.get(PULL, d / "model-runs.parquet"); want = json.loads(store.get(PULL_LIST, work / "fingerprint.json").read_text())
        if sha(p) != want["sha256"]:
            fail("the saved pull has changed")
    else:
        if PULL in have:
            fail("a pull was saved without its fingerprint: stop and look")
        if len(new) != 1:
            fail(f"{len(new)} pulled files, expected 1")
        p = new[0]; want = {"sha256": sha(p), "bytes": p.stat().st_size}
        (work / "fingerprint.json").write_text(json.dumps(want) + "\n")
        store.put_new(PULL, p); store.put_new(PULL_LIST, work / "fingerprint.json")
    print(f"model runs sha256 {want['sha256']} ({want['bytes']:,} bytes)")


def start(store: Store, run_id: str, work: Path) -> None:
    not_started(store)
    if PULL_LIST not in store.list(HOME + "pull/"):
        fail("the model runs are not saved yet")
    p = work / "started.json"; p.write_text(json.dumps({"run_id": run_id, "freeze": FREEZE}) + "\n")
    store.put_new(STARTED, p)
    print("started marker written: this check cannot start again")


def notes(r: dict) -> list[str]:
    """Report notes only. The outcome word comes from the frozen scorer and is never changed here."""
    if abs(r["lo"]) <= NEAR:
        return [f"FLAG: the low end of the range ({r['lo']:+.4f}) is within {NEAR} of zero. Open-Meteo's stored past runs have shifted by a few percent since "
                "they were issued (ECMWF 3.5%, GEM 1.5% in water), so the outcome could turn on which copy was read. The outcome stands as scored."]
    return []


def finish(store: Store, work: Path, run_id: str) -> None:
    r = json.loads((work / "result.json").read_text())
    if json.loads(store.get(STARTED, work / "s.json").read_text())["run_id"] != run_id:
        fail("the started marker belongs to another run")
    doc = {"run_id": run_id, "freeze": FREEZE, "outcome": r["outcome"], "report_notes": notes(r), "result": r}
    p = work / "saved.json"; p.write_text(json.dumps(doc, indent=1) + "\n")
    store.put_new(RESULT, p)
    print(json.dumps(doc, indent=1))


def main(argv=None) -> None:
    a = argparse.ArgumentParser(); a.add_argument("step", choices=["copy-gauges", "ready", "pull-state", "save-pull", "start", "finish"])
    for o in ("--store", "--out", "--frozen", "--work", "--run-id"):
        a.add_argument(o)
    x = a.parse_args(argv); s = Store(x.store); w = Path(x.work or "/tmp/anysnow"); w.mkdir(parents=True, exist_ok=True)
    if x.step == "copy-gauges":
        d = copy_gauges(s, Path(x.out), w); print(Path(x.out).read_text()); print(f"{len(d['files'])} gauge files copied and fingerprinted; none opened")
    elif x.step == "ready":
        ready(s, Path(x.frozen), w)
    elif x.step == "pull-state":
        print("yes" if s.list(HOME + "pull/") else "no")
    elif x.step == "save-pull":
        save_pull(s, w)
    elif x.step == "start":
        start(s, x.run_id, w)
    else:
        finish(s, w, x.run_id)


if __name__ == "__main__":
    main()
