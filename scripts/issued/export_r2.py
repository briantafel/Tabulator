#!/usr/bin/env python3
"""Add the paid source's scrapes held in the R2 archive to the issued export (rule A6 of prereg.json).

    python3 scripts/issued/export_r2.py <outDir of export_git.py> --store s3://<bucket>

Run AFTER export_git.py on the same <outDir>. Writes
  <outDir>/issued/source=snow-forecast/scrapes.ndjson.gz   PAID: private only
  <outDir>/issued/scrapes-manifest.json                    counts; score.py refuses to run without it
Reads runs/<id>.json and archive/source=snow-forecast/ from 12 days before the first scored day on.

One archive run = one scrape = one issue. committed_at (when it counts as available) is the run's start plus the time the
paid source took, i.e. after its last page; fetched_at is the run's start. A scrape the run did not record as good is left
out whole. A resort needs every one of its pages' mid rows: nothing is filled from another scrape or from git.
Prints counts only. Any read that fails or does not add up stops the run; there is no fallback to git alone.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import re
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from export_git import COLUMNS, PAID_OUT, iso, parse_time
from r2 import Store, fail

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
OUT = "issued/source=snow-forecast/scrapes.ndjson.gz"
MANIFEST = "issued/scrapes-manifest.json"
PREFIX = "archive/source=snow-forecast/"
RUN_ID = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{4}Z-(\d+|local)$")
GIT_COPIES = "backfill-git"  # the archive's own copy of the git history (backfill-git.js): export_git.py has it already
LOOKBACK_DAYS = 12           # longest lead (10) + the decision evening + the 12 h age limit
PERIODS = ("am", "pm", "night")
# Runs whose manifest says the scrape was good but whose rows never reached the bucket. Add one only after checking the
# run's log: {"<run id>": "why"}. Until then such a run stops the export.
KNOWN_LOST: dict[str, str] = {}


def read_parquet(path: Path) -> tuple[int, list[tuple]]:
    """(all rows in the file, the mid-tier snow periods)."""
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    total = con.execute("SELECT count(*) FROM read_parquet(?, hive_partitioning = false)", [str(path)]).fetchone()[0]
    rows = con.execute("""SELECT resort_id, station_id, epoch(valid_start), epoch(valid_end), period_label, value, unit, elevation_m, parser_version
        FROM read_parquet(?, hive_partitioning = false)
        WHERE kind = 'forecast' AND tier = 'mid' AND variable = 'snow' AND period_label IN ('am', 'pm', 'night')""", [str(path)]).fetchall()
    return total, rows


def scrape_rows(run: str, start: datetime, available: datetime, rows: list[tuple], resorts: list[dict], rule: str,
                gaps: Counter) -> list[dict]:
    """One scrape as export rows. A resort with several pages is combined as the app does: periods of the first page,
    daily total the highest (or mean) of the pages' totals."""
    pages: dict = defaultdict(dict)  # (resort, slug) -> {(local date, label): row}
    tz = {r["id"]: ZoneInfo(r["tz"]) for r in resorts}
    for rid, slug, a, b, label, value, unit, elevation, parser in rows:
        if rid not in tz or value is None or not math.isfinite(value) or a is None or b is None:
            gaps["rows left out (unknown resort or no value)"] += 1
            continue
        if unit != "cm":
            fail(f"snow in run {run} is not in cm")
        first = datetime.fromtimestamp(a, timezone.utc)
        key = (first.astimezone(tz[rid]).date().isoformat(), label)
        if key in pages[(rid, slug)]:
            fail(f"run {run} holds one period twice")
        pages[(rid, slug)][key] = (first, datetime.fromtimestamp(b, timezone.utc), float(value), elevation, parser)

    out: list[dict] = []
    for resort in resorts:
        rid, slugs = resort["id"], resort.get("slugs") or []
        got = [pages.get((rid, s)) for s in slugs]
        if not got or not all(got):
            gaps["resort-scrapes missing a page"] += 1
            continue
        base = {"source": "snow-forecast", "paid": True, "kind": "forecast", "resort_id": rid, "tier": "mid",
                "station_id": "+".join(slugs), "issued_at": iso(start), "fetched_at": iso(start), "committed_at": iso(available),
                "variable": "snow", "unit": "cm", "run_id": run}
        for day in sorted({d for d, _ in got[0]}):
            have = [{label for d, label in page if d == day} for page in got]
            if any(h != have[0] for h in have):
                gaps["resort-days where the pages differ"] += 1
                continue
            names = sorted(have[0], key=PERIODS.index)
            totals = [sum(page[(day, n)][2] for n in names) for page in got]
            total = round(sum(totals) / len(totals) if rule == "mean" else max(totals), 2)
            spans = [got[0][(day, n)] for n in names]
            for name, (a, b, value, elevation, parser) in [*zip(names, spans), ("daily", (spans[0][0], spans[-1][1], total, spans[0][3], spans[0][4]))]:
                full = {**base, "elevation_m": elevation, "local_date": day, "valid_start": iso(a), "valid_end": iso(b), "period_label": name,
                        "periods_present": ",".join(names) if name == "daily" else None, "started_before_issue": a < start,
                        "value": value, "parser_version": parser}
                out.append({c: full.get(c) for c in COLUMNS})
    return out


def combine_rule(cfg: dict) -> str:
    """resorts.json "combine" is {"rule": ..., "why": ...}; scrape.js takes .rule and defaults to max."""
    node = cfg.get("combine", {})
    rule = node.get("rule", "max") if isinstance(node, dict) else None
    if rule not in ("max", "mean"):
        fail("resorts.json has a combine rule this export does not know")
    return rule


def export(store: Store, out_dir: Path, resorts_file: dict | None = None, first_day: str | None = None) -> dict:
    target = out_dir.resolve()
    if target == REPO or REPO in target.parents or any((q / ".git").exists() for q in (target, *target.parents)):
        fail("the output folder is inside a repository (paid rows must never sit there)")
    cfg = resorts_file or json.loads((REPO / "src/data/resorts.json").read_text())
    first_day = first_day or json.loads((HERE / "prereg.json").read_text())["window"]["first_valid_day"]
    since = (datetime.fromisoformat(first_day) - timedelta(LOOKBACK_DAYS)).date().isoformat()

    git_file = target / PAID_OUT
    if not git_file.is_file():
        fail("run export_git.py into this folder first")
    with gzip.open(git_file, "rt", encoding="utf-8") as f:
        in_git = {json.loads(line)["issued_at"] for line in f if line.strip()}

    manifests = {}
    for key in store.list("runs/"):
        run = key[len("runs/"):].removesuffix(".json")
        if key.endswith(".json") and RUN_ID.match(run) and run[:10] >= since:
            manifests[run] = key
    files = {}
    for key in store.list(PREFIX):
        run = key.rsplit("/", 1)[-1].removesuffix(".parquet")
        if run == GIT_COPIES:
            continue
        if not key.endswith(".parquet") or not RUN_ID.match(run):
            fail(f"a file in the archive that this export does not understand: {key}")
        if run[:10] >= since:
            files[run] = key
    if not manifests or not files:
        fail("the bucket lists no run records or no archived scrapes since " + since)

    rule = combine_rule(cfg)
    counts: Counter = Counter()
    gaps: Counter = Counter()
    final = target / OUT
    final.parent.mkdir(parents=True, exist_ok=True)
    part = final.with_suffix(".part")
    digest = hashlib.sha256()
    total = 0
    with tempfile.TemporaryDirectory() as tmp, gzip.open(part, "wt", encoding="utf-8") as out:
        records = store.get_runs(sorted(manifests.values()), Path(tmp) / "runs")
        for run in sorted(set(manifests) | set(files)):
            if run not in manifests:
                fail(f"archived scrape {run} has no run record")
            try:
                m = json.loads(records[manifests[run]].read_text())
                sf = (m.get("sources") or {}).get("snow-forecast")   # other jobs write runs/ records too
                if sf is None:
                    if run in files:
                        fail(f"run {run} has archived rows but its record does not list the paid source")
                    continue
                if sf.get("ok") is not True:
                    counts["failed or partial scrapes left out"] += 1
                    continue
                start = parse_time(m["fetchedAt"])
                seconds = float(sf["seconds"])
                expected = int(sf["rows"])
            except (ValueError, KeyError, TypeError, AttributeError):
                fail(f"run record {run} is not readable")
            if run not in files:
                if run in KNOWN_LOST:
                    counts["scrapes known lost"] += 1
                    continue
                fail(f"run {run} records a good scrape but the archive holds no rows for it")
            try:
                n, rows = read_parquet(store.get(files[run], Path(tmp) / "run.parquet"))
            except SystemExit:
                raise
            except Exception as e:
                fail(f"the archived scrape {run} could not be read ({type(e).__name__})")
            if n != expected:
                fail(f"the archived scrape {run} holds {n} rows, its run record says {expected}")
            if iso(start) in in_git:
                counts["copies of a git issue left out"] += 1
                continue
            # +1: seconds is rounded. Never earlier than the last page.
            available = start + timedelta(seconds=math.ceil(seconds) + 1)
            made = scrape_rows(run, start, available, rows, cfg["resorts"], rule, gaps)
            if not made:
                fail(f"the scrape {run} is recorded as good but holds no usable mid-tier snow")
            for r in made:
                line = json.dumps(r, separators=(",", ":")) + "\n"
                digest.update(line.encode())
                out.write(line)
            total += len(made)
            counts["scrapes added"] += 1
    if not counts["scrapes added"]:
        fail("no archived scrape could be used since " + since)
    part.replace(final)
    manifest = {"complete": True, "since": since, "rows": total, "sha256": digest.hexdigest(), "counts": dict(counts), "gaps": dict(gaps),
                "known_lost": KNOWN_LOST}
    (target / MANIFEST).write_text(json.dumps(manifest, indent=1))
    return manifest


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out_dir", type=Path)
    ap.add_argument("--store", required=True)
    a = ap.parse_args(argv)
    m = export(Store(a.store), a.out_dir)
    print(f"paid source: {m['rows']} rows from the R2 archive since {m['since']}; "
          + "; ".join(f"{k} {v}" for k, v in sorted({**m['counts'], **m['gaps']}.items())), file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
