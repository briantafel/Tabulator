#!/usr/bin/env python3
"""One-off pull for the past-winter wind test: HRRR and NBM forecast gusts read AT four Colorado ridge stations.

    python3 scripts/archive/station_gust.py <workDir> pull [--model hrrr|nbm|all] [--dry-run] [--limit N]
    python3 scripts/archive/station_gust.py <workDir> check
    python3 scripts/archive/station_gust.py <workDir> layout | positions

Rules: scripts/wind/prereg.json (branch claude/wind-prereg). Everything that may still change is in the
CONFIG block below. This script reads forecasts only: it never reads an observation and computes no score.

pull   one row per station, run and instant, as issued: source=station-gust, variable gust_inst (km/h), period_label
       instant, resort_id null, valid_start = valid_end. One parquet per model and month of the run, uploaded as each
       month finishes, then one marker per run (station-gust/done/<model>-<yyyymmddhh>.json, which lists the forecast
       hours the source does not have). Marked runs are skipped. A missing hour is a gap: no row, never zero, never
       another run's value. A run whose rows are already in the bucket but has no marker (a stopped job) is marked
       from those rows and not written again. It also refuses unless scripts/wind/prereg.json is on the branch,
       has nothing pending, has the sha256 pinned here (PREREG_SHA256) and lists the same stations, hours, cycles, run dates and winters as CONFIG.
       Every marker and upload record carries that hash; a marker or uploaded month with another, or none, stops it. A pull, dry or real, refuses to start while any station position is pending. No gust value of the
       pool stations is ever printed: counts, gaps and pass/fail only. --dry-run uploads nothing and marks nothing; --limit N takes only N runs per model (dry only).
check  the same fetch code at the Breckenridge resort point, whose gusts are already archived as 6-hour maxima
       (gust-backfill.yml): HRRR 18z over all hours and NBM 12z. Forecast against forecast only; prints matches and
       grid-point distances. Exit 1 unless every block matches to 0.01 km/h.
layout   (refuses like pull until the rules file is here and agrees) one HRRR run in each added winter (2021-22 to 2023-24) against a 2024-25 run: same field, grid and cell,
           read at the resort point of check, never at a pool station.
positions  for each station its position in CONFIG and those of the repo and IEM metadata: grid cell, distance to the
           cell's edge and model terrain height.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import subprocess
import sys
import time
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import extra_models as em  # noqa: E402
import nbm  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "wind"))
import on_main  # noqa: E402
from regional_eps import grib_messages  # noqa: E402
from upper_air import bucket, get_range, grid_from, http, iso, log, nearest, parse_noaa_idx  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]

# ---------------------------------------------------------------- CONFIG (the spec's choices, all in one place)
STATIONS = (  # id, lat, lon: scripts/wind/prereg.json, station_pool.stations (claude/wind-prereg e4f2fee7, amendment 3)
    ("iem:KCPW", 37.4930, -106.8011),   # Wolf Creek Pass, the map pin on the state's page
    ("iem:KCCU", 39.475, -106.1525),    # Copper Mountain
    ("iem:K0CO", 39.7954, -105.7639),   # Berthoud Pass
    ("iem:KC99", 39.8689, -105.5533),   # Dakota Hill
)  # iem:KMYP (Monarch Pass) is held out by the rules: not pulled
MAX_KM = 3.0
SOURCES = {  # model -> run cycle (UTC), forecast hours, run dates (inclusive)
    "hrrr": dict(field="GUST:surface", cycle=18, hours=tuple(range(20, 30)), runs="20211031-20220429,20221031-20230429,20231031-20240429,20241031-20250429,20251031-20260429"),
    "nbm": dict(field="GUST:10 m above ground", cycle=18, hours=(21, 24, 27, 45, 48, 51, 69, 72, 75), runs="20241029-20250429,20251029-20260429"),
}
CHECK = {  # the match check: resort point and runs whose 6-hour gust_max is already archived
    "resort": "breckenridge",
    "hrrr": ("2025011518", "2025122018", "2026031018"),
    "nbm": ("2025011512", "2025122012", "2026031012"),
}
# ----------------------------------------------------------------

# Brian's questions that the rules file must carry (pending_brian.items). "add_<station>" refused: that station leaves the pool.
BRIAN_ITEMS = ("add_KMYP", "add_KC99", "under_covered_station_leaves", "hrrr_three_judging_winters", "positions_K0CO_KMYP")
PREREG = ROOT / "scripts/wind/prereg.json"  # arrives from claude/wind-prereg; any pull refuses without it
# the one rules file a pull runs under (amendment 3). A new amendment needs a new value here, with the config it brings.
PREREG_SHA256 = "45509d6242b2ad7836f46b746fe64310a577a1a6db83de0bbf7c182e49fad020"
SOURCE = "station-gust"
PARSER_VERSION = "station-gust-1"
VALUE_BOUNDS = (0.0, 450.0)      # km/h, one instant
MONTH_MEAN_BOUNDS = (5.0, 150.0)  # km/h, mean of a model-month over all stations
LAYOUT_RUNS = {"reference": "2025011518", "new": ("2022011518", "2023011518", "2024011518")}  # HRRR, one per added winter
MATCH_TOL = 0.01
TIME_LIMIT_S = 165 * 60


def pending() -> list[str]:
    return [s for s, la, lo in STATIONS if la is None or lo is None]


def points() -> list[dict]:
    """The stations that have a position (pull() refuses while one is pending)."""
    return [{"id": s, "latlon": [la, lo]} for s, la, lo in STATIONS if la is not None and lo is not None]


def km(a: float, b: float, c: float, d: float) -> float:
    p, q = math.radians(a), math.radians(c)
    return 2 * 6371 * math.asin(math.sqrt(math.sin((q - p) / 2) ** 2 +
                                          math.cos(p) * math.cos(q) * math.sin(math.radians(d - b) / 2) ** 2))


def cycles_of(model: str) -> list[datetime]:
    cfg = SOURCES[model]
    return sorted(em.range_cycles(cfg["runs"], (cfg["cycle"],)))


# ---------------------------------------------------------------- the rules file must agree before a real pull
def config_winters(model: str) -> set[tuple[str, str]]:
    """(first, last) lift day covered at every lead, per run range: a run of date D serves day D + lead."""
    cfg = SOURCES[model]
    leads = [(cfg["cycle"] + h) // 24 for h in cfg["hours"]]
    day = lambda s, n: f"{datetime.strptime(s, '%Y%m%d') + timedelta(days=n):%Y-%m-%d}"
    return {(day(a, max(leads)), day(b, min(leads))) for a, b in (r.split("-") for r in cfg["runs"].split(","))}


def winters_in(node) -> set[tuple[str, str]]:
    if isinstance(node, dict) and "first_valid_day" in node:
        return {(node["first_valid_day"], node.get("last_valid_day"))}
    children = node.values() if isinstance(node, dict) else node if isinstance(node, list) else ()
    return set().union(*(winters_in(c) for c in children)) if children else set()


def pending_flags(node, path="") -> list[str]:
    """Every other place that says something is pending: a value "pending", or any non-empty key with "pending" in its
    name. pending_brian itself is judged by brian_problems."""
    if isinstance(node, str):
        return [path] if node.strip().lower() == "pending" else []
    if isinstance(node, dict):
        out = [f"{path}{k}" for k, v in node.items() if "pending" in str(k).lower() and v and f"{path}{k}" != "pending_brian"]
        return out + [x for k, v in node.items() for x in pending_flags(v, f"{path}{k}.")]
    if isinstance(node, list):
        return [x for i, v in enumerate(node) for x in pending_flags(v, f"{path}{i}.")]
    return []


def brian_problems(d: dict) -> list[str]:
    """Fails closed: the items must be there, and each status must be exactly "approved" or "refused"."""
    block = d.get("pending_brian")
    items = block.get("items") if isinstance(block, dict) else None
    if not isinstance(items, list) or not items or not all(isinstance(i, dict) and isinstance(i.get("id"), str) for i in items):
        return ["pending_brian.items is missing or not a list of questions with ids"]
    ids = [i["id"] for i in items]
    out = [f"pending_brian.items lacks {n}" for n in BRIAN_ITEMS if n not in ids]
    if len(set(ids)) != len(ids):
        out.append("pending_brian.items lists an id twice")
    pool = {s["station_id"] for s in d["station_pool"]["stations"]}
    for i in items:
        if i.get("status") not in ("approved", "refused"):
            out.append(f"{i['id']}: status is not 'approved' or 'refused' (still pending)")
        elif i["status"] == "refused" and i["id"].startswith("add_"):
            station = "iem:" + i["id"][4:]
            if station in pool or station in {s for s, _, _ in STATIONS}:
                out.append(f"{i['id']} was refused but {station} is still in the pool or the config")
        elif i["status"] == "refused" and i["id"] != "under_covered_station_leaves":
            out.append(f"{i['id']} was refused and this code does not know what that removes")
    return out


def no_twice(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError(f"a key appears twice: {sorted(k for k in set(keys) if keys.count(k) > 1)}")
    return dict(pairs)


def prereg_problems(path: Path | None = None) -> list[str]:
    """Why the rules file does not allow a real pull; empty when it does. A file it cannot read this way is a refusal."""
    path = path or PREREG
    if not path.exists():
        return ["scripts/wind/prereg.json is not on this branch"]
    try:
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        if sha != PREREG_SHA256:
            return [f"prereg.json sha256 is {sha}, not the pinned {PREREG_SHA256}"]
        d = json.loads(path.read_text(), object_pairs_hook=no_twice)
        out = brian_problems(d) + [f"pending in prereg.json: {p.rstrip('.')}" for p in pending_flags(d)]
        theirs = sorted(((s["station_id"], s["lat"], s["lon"]) for s in d["station_pool"]["stations"]), key=lambda s: s[0])
        if theirs != sorted(STATIONS, key=lambda s: s[0]):
            out.append("stations differ from the config")
        held = {x["station_id"] for x in d["station_pool"].get("held_out", [])} & {x for x, _, _ in STATIONS}
        if held:
            out.append(f"held out by the rules but in the config: {', '.join(sorted(held))}")
        if set(d["sources"]) != set(SOURCES):
            out.append(f"sources differ: prereg has {sorted(d['sources'])}")
        for model in sorted(set(SOURCES) & set(d["sources"])):
            src, cfg = d["sources"][model], SOURCES[model]
            if src.get("model") != model:
                out.append(f"{model}: model differs")
            if src.get("field") != cfg["field"]:
                out.append(f"{model}: field differs")
            if tuple(src["forecast_hours"]) != cfg["hours"]:
                out.append(f"{model}: forecast hours differ")
            if src["cycle_utc"] != cfg["cycle"]:
                out.append(f"{model}: cycle differs")
            if [f"{a}/{b}".replace("-", "").replace("/", "-") for a, b in src["run_dates"]] != cfg["runs"].split(","):
                out.append(f"{model}: run dates differ")
            # a source's own winters if it lists them, else the file's
            winters = winters_in(src.get("winters", d.get("winters")))
            if winters != config_winters(model):
                out.append(f"{model}: winters differ (prereg {sorted(winters)}, config {sorted(config_winters(model))})")
        return out
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        return [f"prereg.json could not be read as expected: {type(e).__name__} {e}"]


# ---------------------------------------------------------------- fetch (used by both pull and check)
def hrrr_url(cycle: datetime, lead: int) -> str:
    return f"{em.HRRR_URL}/hrrr.{cycle:%Y%m%d}/conus/hrrr.t{cycle:%H}z.wrfsfcf{lead:02d}.grib2"


def nbm_gust_line(idx_text: str, lead: int) -> tuple[int, int | None] | None:
    """The byte range of the one deterministic 'GUST:10 m above ground' line. parse_idx already drops lines with a
    suffix (ens std dev, probability, percentile). None unless exactly one is left."""
    hit = [(a, b) for a, b, v, level, fc in nbm.parse_idx(idx_text)
           if (v, level, fc) == ("GUST", "10 m above ground", f"{lead} hour fcst")]
    return hit[0] if len(hit) == 1 else None


def locate(model: str, cycle: datetime, hours) -> dict[int, tuple[str, tuple[int, int | None]] | None]:
    """hour -> (grib url or key, byte range), or None when the source does not have that hour's file (404).
    A file that is there without the gust line is a changed inventory: raise."""
    listing = nbm.list_leads(cycle) if model == "nbm" else None

    def one(lead):
        try:
            if model == "hrrr":
                url = hrrr_url(cycle, lead)
                hit = em.hrrr_gust_picks(parse_noaa_idx(http(url + ".idx").decode()), lead)
                rng = (hit[0][0]["start"], hit[0][0]["end"]) if len(hit) == 1 else None
            else:
                url = listing.get(lead)
                if url is None:
                    return lead, None
                rng = nbm_gust_line(nbm.http(f"{nbm.BUCKET_URL}/{url}.idx").decode(), lead)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return lead, None
            raise
        if not rng:
            raise RuntimeError(f"{model} {cycle:%Y%m%d%H} f{lead:03d}: no single gust line in the .idx; the inventory format may have changed")
        return lead, (url, rng)

    with ThreadPoolExecutor(max_workers=8) as pool:
        return dict(pool.map(one, hours))


def grid_points(model: str, ref, pts_wanted: list[dict]) -> dict[str, tuple[int, float, float]]:
    """id -> (cell, lat, lon): the nearest grid point, at most MAX_KM away. Every asked point must have one."""
    url, rng = ref
    if model == "hrrr":
        lat, lon = grid_from(get_range(url, *rng))
        out = nearest(lat, lon, pts_wanted, MAX_KM)
    else:
        out = nbm.grid_points(url, rng, pts_wanted)
    lacking = [p["id"] for p in pts_wanted if p["id"] not in out]
    if lacking:
        raise RuntimeError(f"{model}: no grid point within {MAX_KM} km of {', '.join(lacking)}")
    return out


def field(model: str, ref) -> np.ndarray:
    """The whole gust field in m/s, grid order as grid_points reads it."""
    url, rng = ref
    if model == "nbm":
        return nbm.fetch_field(url, rng)
    msgs = [np.asarray(v, dtype=float) for _, v in grib_messages(get_range(url, *rng))]
    if len(msgs) != 1:
        raise RuntimeError(f"{url}: {len(msgs)} GRIB messages in one index entry")
    return msgs[0]


def read_points(model: str, refs: dict, pts: dict) -> dict[int, np.ndarray]:
    """hour -> gust in m/s at pts (in pts order), NaN where the field has no value. Hours the source lacks are left out."""
    cells = np.array([pts[i][0] for i in pts])

    def one(item):
        lead, ref = item
        v = np.asarray(field(model, ref), dtype=float)[cells]
        return lead, np.where(np.abs(v) > 1e19, np.nan, v)

    with ThreadPoolExecutor(max_workers=8) as pool:
        return dict(pool.map(one, [(l, r) for l, r in refs.items() if r is not None]))


# ---------------------------------------------------------------- rows
def rows_of(model: str, cycle: datetime, vals: dict[int, np.ndarray], pts: dict, fetched_at: str, run_id: str):
    """-> (rows, [station@hour with no value])."""
    rows, holes = [], []
    for lead in sorted(vals):
        t = iso(cycle + timedelta(hours=lead))
        for k, sid in enumerate(pts):
            v = float(vals[lead][k]) * 3.6
            if not math.isfinite(v):
                holes.append(f"{sid}@f{lead:03d}")
                continue
            if not VALUE_BOUNDS[0] <= v <= VALUE_BOUNDS[1]:
                raise RuntimeError(f"implausible gust at {sid} f{lead:03d} (outside the fixed bounds): not archived")
            rows.append({
                "source": SOURCE, "kind": "forecast", "resort_id": None, "tier": None, "elevation_m": None,
                "lat": round(pts[sid][1], 4), "lon": round(pts[sid][2], 4), "station_id": sid,
                "issued_at": iso(cycle), "fetched_at": fetched_at, "valid_start": t, "valid_end": t,
                "period_label": "instant", "variable": "gust_inst", "value": round(v, 2), "value_text": None, "unit": "km/h",
                "model": model, "member": None, "run_id": run_id, "parser_version": PARSER_VERSION,
            })
    return rows, holes


def done_keys(work: Path) -> set[str]:
    """The marked runs. Every marker is read: one written under another rules file, or under none, stops the pull."""
    prefix = f"s3://{os.environ['R2_BUCKET']}/station-gust/done/"
    r = bucket("ls", prefix)
    if r.returncode and (r.returncode != 1 or r.stderr.strip()):  # `ls` of an empty prefix: exit 1, no stderr
        raise RuntimeError(f"listing done markers failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
    keys = {l.split()[-1][:-5] for l in r.stdout.splitlines() if l.strip().endswith(".json")}
    if not keys:
        return keys
    d = work / "done"
    d.mkdir(parents=True, exist_ok=True)
    r = bucket("cp", prefix, str(d), "--recursive", "--exclude", "*", "--include", "*.json")
    if r.returncode:
        raise RuntimeError(f"reading done markers failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
    other = sorted(k for k in keys if recorded_hash(d / f"{k}.json") != PREREG_SHA256)
    if other:
        raise SystemExit(f"REFUSED: {len(other)} done markers carry another rules file hash, or none (first {other[0]}); look by hand")
    return keys


def recorded_hash(path: Path) -> str | None:
    """The rules hash a marker or an upload record carries; None when the file is absent or cannot be read so."""
    try:
        return json.loads(path.read_text())["prereg_sha256"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def uploaded_under(work: Path, run_id: str) -> str | None:
    """The rules hash an upload was made under, from station-gust/upload/<run_id>.json (written before its rows)."""
    d = work / "upload-records"
    d.mkdir(parents=True, exist_ok=True)
    prefix = f"s3://{os.environ['R2_BUCKET']}/station-gust/upload/"
    r = bucket("cp", prefix, str(d), "--recursive", "--exclude", "*", "--include", f"{run_id}.json")
    if r.returncode:
        raise RuntimeError(f"could not read the upload record of {run_id}: {r.stderr.strip()[-300:]}")
    return recorded_hash(d / f"{run_id}.json")


def upload(src: Path, key: str, *extra: str) -> None:
    r = bucket("cp", str(src), f"s3://{os.environ['R2_BUCKET']}/{key}", *extra)
    if r.returncode:
        raise RuntimeError(f"upload of {key} failed: {r.stderr[-300:]}")


def write_month(work: Path, model: str, month: str, run_id: str, rows: list[dict], markers: list[dict], dry: bool) -> None:
    """The upload record (which rules file) first, then parquet, then markers: no row is in the bucket without its
    record, and a run is marked only when its rows are."""
    d = work / run_id
    if rows:
        mean = sum(r["value"] for r in rows) / len(rows)
        if not MONTH_MEAN_BOUNDS[0] <= mean <= MONTH_MEAN_BOUNDS[1]:
            raise RuntimeError("unit check failed, not archived: the month mean is outside the fixed bounds")
        (d / "rows").mkdir(parents=True, exist_ok=True)
        with gzip.open(d / "rows" / f"{SOURCE}.ndjson.gz", "wt") as f:
            for r in rows:
                f.write(json.dumps(r) + "\n")
        subprocess.run([sys.executable, str(ROOT / "scripts/archive/to_parquet.py"), str(d / "rows"), str(d / "up/archive"),
                        run_id, month], check=True)
    if dry:
        return
    if rows:
        (d / "record").mkdir(parents=True, exist_ok=True)
        (d / "record" / f"{run_id}.json").write_text(json.dumps(
            {"run_id": run_id, "prereg_sha256": PREREG_SHA256, "parser_version": PARSER_VERSION}))
        upload(d / "record", "station-gust/upload/", "--recursive")
        upload(d / "up", "", "--recursive")
    write_markers(d, markers)


def write_markers(d: Path, markers: list[dict]) -> None:
    (d / "markers").mkdir(parents=True, exist_ok=True)
    for m in markers:
        (d / "markers" / f"{m['key']}.json").write_text(json.dumps(m))
    upload(d / "markers", "station-gust/done/", "--recursive")


def source_grid(model: str, cycles: list[datetime]) -> dict:
    """The grid points, read from the first of these runs that the source has."""
    for cycle in cycles:
        present = [r for r in locate(model, cycle, SOURCES[model]["hours"]).values() if r is not None]
        if present:
            return grid_points(model, present[0], points())
    raise RuntimeError("the source has none of this month's runs, so the rows in the bucket cannot be checked")


def confirm_gaps(model: str, cycle: datetime, gaps: list[tuple[str, int]], pts: dict) -> None:
    """A row that is not in the bucket is a source gap only if the source still lacks it: the hour's file is a 404, or
    the field has no value at that point. Otherwise the upload was not the whole run: raise."""
    refs = locate(model, cycle, sorted({h for _, h in gaps}))
    vals = read_points(model, refs, pts) if any(r is not None for r in refs.values()) else {}
    order = list(pts)
    there = [f"{s}@f{h:03d}" for s, h in gaps if refs[h] is not None and math.isfinite(float(vals[h][order.index(s)]))]
    if there:
        raise RuntimeError(f"{model}-{cycle:%Y%m%d%H}: the bucket lacks {len(there)} rows that the source has (first {there[0]}); "
                           "not marked, look by hand")


def recover(work: Path, model: str, month: str, todo: list[datetime], of_month: list[datetime]) -> list[dict]:
    """Markers for the runs whose rows are already in the bucket: an earlier dispatch uploaded the month and stopped
    before (or while) marking it. Such a run is marked from its rows and never written again. One month file is one
    upload. Every row of every matched file must be what this config would write, or the month fails: todo is the unmarked
    runs, of_month all runs of the month."""
    import duckdb
    d = work / "present" / f"{model}-{month}"
    d.mkdir(parents=True, exist_ok=True)
    prefix = f"s3://{os.environ['R2_BUCKET']}/archive/source={SOURCE}/month={month}/"
    r = bucket("cp", prefix, str(d), "--recursive", "--exclude", "*", "--include", f"bf-stngust-{model}-{month.replace('-', '')}-*")
    if r.returncode:
        raise RuntimeError(f"could not read what is already in the bucket ({prefix}): {r.stderr[-300:]}")
    files = sorted(str(p) for p in d.glob("*.parquet"))
    if not files:
        return []
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    cur = con.execute("SELECT filename, source, kind, model, variable, unit, period_label, parser_version, station_id, lat, lon, "
                      "epoch(issued_at) AS issued, epoch(valid_start) AS starts, epoch(valid_end) AS ends, run_id, value "
                      "FROM read_parquet(?, union_by_name = true, filename = true, hive_partitioning = false)", [files])
    names = [c[0] for c in cur.description]
    found = [dict(zip(names, x)) for x in cur.fetchall()]
    empty = sorted(Path(f).name for f in set(files) - {x["filename"] for x in found})
    if empty:
        raise RuntimeError(f"a file in the bucket has no rows: {', '.join(empty)}; look by hand")
    pts, hours = source_grid(model, of_month), SOURCES[model]["hours"]
    runs = {c.timestamp() for c in of_month}
    fixed = {"source": SOURCE, "kind": "forecast", "model": model, "variable": "gust_inst", "unit": "km/h",
             "period_label": "instant", "parser_version": PARSER_VERSION}
    wrong: dict[str, int] = {}
    for x in found:
        bad = [k for k, v in fixed.items() if x[k] != v]
        if x["issued"] not in runs:
            bad.append("run time")
        if x["ends"] is None or x["issued"] is None or (x["ends"] - x["issued"]) / 3600 not in hours or x["starts"] != x["ends"]:
            bad.append("valid_end")
        p = pts.get(x["station_id"])
        if p is None:
            bad.append("station")
        elif (x["lat"], x["lon"]) != (round(p[1], 4), round(p[2], 4)):
            bad.append("grid point")
        v = x["value"]
        if v is None or not math.isfinite(v) or not VALUE_BOUNDS[0] <= v <= VALUE_BOUNDS[1]:
            bad.append("value")
        for k in bad:
            wrong[k] = wrong.get(k, 0) + 1
    if wrong:
        raise RuntimeError("rows in the bucket have an unexpected " + ", ".join(f"{k} ({n} rows)" for k, n in wrong.items())
                           + "; look by hand")
    keys = [(x["station_id"], x["issued"], x["ends"]) for x in found]
    if len(set(keys)) != len(keys):
        raise RuntimeError("the bucket already holds the same row twice; look by hand")
    unknown = sorted(str(i) for i in {x["run_id"] for x in found} if i is None or uploaded_under(work, i) != PREREG_SHA256)
    if unknown:
        raise RuntimeError(f"rows in the bucket were not uploaded under the pinned rules file, or it cannot be known which "
                           f"(run_id {', '.join(unknown)}); not marked, look by hand")
    markers = []
    for cycle in todo:
        rows = [x for x in found if x["issued"] == cycle.timestamp()]
        if not rows:
            continue
        got = {(x["station_id"], int((x["ends"] - x["issued"]) / 3600)) for x in rows}
        gaps = [(s, h) for s in pts for h in hours if (s, h) not in got]
        if gaps:
            confirm_gaps(model, cycle, gaps, pts)
        missing = [h for h in hours if all(x != h for _, x in got)]
        markers.append({"key": f"{model}-{cycle:%Y%m%d%H}", "cycle": iso(cycle), "model": model, "rows": len(rows),
                        "missing_hours": missing, "missing_values": [f"{s}@f{h:03d}" for s, h in gaps if h not in missing],
                        "run_id": rows[0]["run_id"], "parser_version": PARSER_VERSION, "prereg_sha256": PREREG_SHA256,
                        "recovered": True})
    return markers


def pull(work: Path, models: list[str], dry: bool, limit: int) -> int:
    if why := on_main.problem():
        raise SystemExit(f"REFUSED, no pull, dry or real: {why}")
    if not dry and not os.environ.get("R2_BUCKET"):
        raise SystemExit("no bucket: set R2_BUCKET (or use --dry-run)")
    if limit and not dry:
        raise SystemExit("--limit is for dry runs only")
    why = ([f"position pending for {', '.join(pending())}; forecasting sets it in STATIONS"] if pending() else []) + prereg_problems()
    if why:  # a dry run too: reading forecasts at the pool's points is what freezes the test's rules
        raise SystemExit("REFUSED, no pull, dry or real: " + "; ".join(why))
    started = time.time()
    done = done_keys(work) if os.environ.get("R2_BUCKET") else set()
    gh = f"{os.environ.get('GITHUB_RUN_ID', 'local')}-{os.environ.get('GITHUB_RUN_ATTEMPT', '1')}"
    fetched_at = iso(datetime.now(timezone.utc))
    lines, failures = [f"rules file sha256 {PREREG_SHA256}"], []
    for model in models:
        wanted = cycles_of(model)
        todo = [c for c in wanted if f"{model}-{c:%Y%m%d%H}" not in done]
        lines.append(f"{model}: {len(wanted)} runs wanted, {len(wanted) - len(todo)} already marked (skipped), {len(todo)} to take")
        log(lines[-1])
        if limit:
            todo = todo[:limit]
            lines.append(f"{model}: DRY SAMPLE, only the first {len(todo)} of them")
        hours, pts, total, gaps, runs = SOURCES[model]["hours"], None, 0, [], 0
        checked_month = None
        for month in sorted({f"{c:%Y-%m}" for c in todo}):
            if time.time() - started > TIME_LIMIT_S:
                failures.append(f"{model} {month} and later: time limit, not run (dispatch again; marked runs are skipped)")
                break
            run_id = f"bf-stngust-{model}-{month.replace('-', '')}-{gh}"
            rows, markers, t0 = [], [], time.time()
            of_month = [c for c in todo if f"{c:%Y-%m}" == month]
            written_before = any(f"{c:%Y-%m}" == month and f"{model}-{c:%Y%m%d%H}" in done for c in wanted)
            if not dry:
                try:
                    found = recover(work, model, month, of_month, [c for c in wanted if f"{c:%Y-%m}" == month])
                    if found:
                        write_markers(work / f"recovered-{run_id}", found)
                        written_before = True
                        runs_back = {m["key"] for m in found}
                        of_month = [c for c in of_month if f"{model}-{c:%Y%m%d%H}" not in runs_back]
                        lines.append(f"  {model} {month}: {len(found)} runs already in the bucket, marked, not written again")
                        log(lines[-1])
                except Exception as e:  # never write over what could not be checked
                    failures.append(f"{model} {month}: {e}")
                    log(f"  FAILED {failures[-1]}")
                    continue
            for cycle in of_month:
                key = f"{model}-{cycle:%Y%m%d%H}"
                try:
                    refs = locate(model, cycle, hours)
                    present = [r for r in refs.values() if r is not None]
                    if present and checked_month != month:  # the grid is read again each month: a changed grid must not pass
                        now_pts = grid_points(model, present[0], points())
                        if pts is None:
                            pts = now_pts
                            for p in points():
                                sid, (la, lo) = p["id"], p["latlon"]
                                lines.append(f"  {model} {sid}: grid point {pts[sid][1]:.4f},{pts[sid][2]:.4f}, {km(la, lo, pts[sid][1], pts[sid][2]):.2f} km away")
                                log(lines[-1])
                        elif now_pts != pts:
                            raise RuntimeError("the model grid differs from the first month's")
                        checked_month = month
                    vals = read_points(model, refs, pts) if present else {}
                    got, holes = rows_of(model, cycle, vals, pts, fetched_at, run_id) if present else ([], [])
                except Exception as e:  # this run gets no marker and is asked again; the others go on
                    failures.append(f"{key}: {e}")
                    log(f"  FAILED {failures[-1]}")
                    continue
                missing = [h for h in hours if refs[h] is None]
                if missing or holes:
                    gaps.append(f"{key}: no file for f{missing}" if missing else f"{key}: no value at {holes}")
                    log(f"  GAP {gaps[-1]}")
                rows += got
                markers.append({"key": key, "cycle": iso(cycle), "model": model, "rows": len(got), "missing_hours": missing,
                                "missing_values": holes, "run_id": run_id, "parser_version": PARSER_VERSION,
                                "prereg_sha256": PREREG_SHA256})
            if not markers:
                continue
            if not rows and not written_before:
                failures.append(f"{model} {month}: not one file in {len(markers)} runs; more likely a wrong address than a gap, nothing marked")
                continue
            try:
                write_month(work, model, month, run_id, rows, markers, dry)
            except Exception as e:
                failures.append(f"{model} {month}: {e}")
                log(f"  FAILED {failures[-1]}")
                continue
            total += len(rows)
            runs += len(markers)
            # counts only: the values of the pool stations are not printed anywhere
            log(f"  {model} {month}: {len(markers)} runs, {len(rows)} rows, plausibility pass, {time.time() - t0:.0f} s"
                + (" (dry run)" if dry else ", uploaded"))
        lines.append(f"{model}: {runs} runs, {total} rows{' (dry run, nothing uploaded)' if dry else ''}, {len(gaps)} runs with gaps")
        lines += [f"  gap {g}" for g in gaps]
    lines += [f"FAILED {f}" for f in failures]
    report("station-gust pull", lines)
    return 1 if failures else 0


# ---------------------------------------------------------------- match check
def archived_gust_max(work: Path, model: str, cycle: datetime, resort: str) -> dict[str, float]:
    """valid_start -> the archived gust_max of that run at the resort."""
    import duckdb
    source, pattern = (("noaa-hrrr", f"{cycle:%Y-%m-%dT%H%M}Z-hrrr-gust-*") if model == "hrrr"
                       else ("nbm", f"*nbmgust-{cycle:%Y%m%d%H}-*"))
    d = work / "archived" / f"{model}-{cycle:%Y%m%d%H}"
    d.mkdir(parents=True, exist_ok=True)
    upload_from = f"s3://{os.environ['R2_BUCKET']}/archive/source={source}/month={cycle:%Y-%m}/"
    r = bucket("cp", upload_from, str(d), "--recursive", "--exclude", "*", "--include", pattern)
    if r.returncode:
        raise RuntimeError(f"download from {upload_from} failed: {r.stderr[-300:]}")
    files = sorted(str(p) for p in d.glob("*.parquet"))
    if not files:
        raise RuntimeError(f"no archived gust file matches {pattern}")
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    q = con.execute("SELECT strftime(valid_start, '%Y-%m-%dT%H:%M:%SZ'), value FROM read_parquet(?, union_by_name = true) "
                    "WHERE variable = 'gust_max' AND model = ? AND resort_id = ? AND issued_at = CAST(? AS TIMESTAMPTZ) "
                    "ORDER BY fetched_at", [files, model, resort, iso(cycle)]).fetchall()
    return dict(q)  # a run loaded twice: the newest fetch wins


def compare(mine: dict[str, float], theirs: dict[str, float]) -> tuple[int, list[str]]:
    """-> (blocks matched, problems). A block only on one side is a problem too."""
    bad = [f"{k}: here {mine.get(k)}, archived {theirs.get(k)}" for k in sorted(set(mine) | set(theirs))
           if k not in mine or k not in theirs or abs(mine[k] - theirs[k]) > MATCH_TOL + 1e-9]
    return len(set(mine) | set(theirs)) - len(bad), bad


def block_maxima(model: str, cycle: datetime, vals: dict[int, np.ndarray]) -> dict[str, float]:
    """The collectors' own 6-hour block functions, on one point."""
    if model == "hrrr":
        inst = {l: {"gust": v * 3.6} for l, v in vals.items()}
        blocks = [(s, arr) for s, _, _, _, arr in em.build_gust_blocks(cycle, inst, em.MODELS["hrrr"]["last"])]
    else:
        blocks = [(s, top) for s, _, top in nbm.gust_blocks(cycle, vals)]
    return {iso(s): round(float(a[0]), 2) for s, a in blocks if math.isfinite(float(a[0]))}


def resort_point() -> list[dict]:
    r = next(x for x in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"] if x["id"] == CHECK["resort"])
    return [{"id": CHECK["resort"], "latlon": list(r.get("latlon") or r.get("nws"))}]


def check(work: Path) -> int:
    resort, point = CHECK["resort"], resort_point()
    la, lo = point[0]["latlon"]
    lines, ok = [], True
    for model in ("hrrr", "nbm"):
        pts = None
        for stamp in CHECK[model]:
            cycle = datetime.strptime(stamp, "%Y%m%d%H").replace(tzinfo=timezone.utc)
            try:
                if model == "hrrr":
                    hours = range(1, em.MODELS["hrrr"]["last"] + 1)
                else:
                    hours = [l for l in sorted(nbm.list_leads(cycle)) if l >= 1 and l % 3 == 0]
                refs = locate(model, cycle, hours)
                if pts is None:
                    pts = grid_points(model, next(x for x in refs.values() if x is not None), point)
                    lines.append(f"{model} {resort}: grid point {km(la, lo, pts[resort][1], pts[resort][2]):.2f} km away")
                n, bad = compare(block_maxima(model, cycle, read_points(model, refs, pts)), archived_gust_max(work, model, cycle, resort))
                ok &= not bad and n > 0
                lines.append(f"{model} {stamp}: {n} blocks match, {len(bad)} do not" + "".join(f"\n    {b}" for b in bad[:12]))
            except Exception as e:
                ok = False
                lines.append(f"{model} {stamp}: FAILED {e}")
            log(lines[-1])
    lines.append("MATCH CHECK PASSED" if ok else "MATCH CHECK FAILED: do not run the pull")
    report("station-gust match check (forecast against forecast only)", lines)
    return 0 if ok else 1


# ---------------------------------------------------------------- layout of the added winters (no values printed)
def message_keys(ref) -> dict:
    """What the gust message says it is, and its grid."""
    import eccodes
    url, rng = ref
    gid = eccodes.codes_new_from_message(get_range(url, *rng))
    try:
        return {k: eccodes.codes_get(gid, k) for k in ("shortName", "units", "typeOfLevel", "level", "gridType", "Nx", "Ny")}
    finally:
        eccodes.codes_release(gid)


def layout(work: Path) -> int:
    """One HRRR run in each added winter against a 2024-25 run: same path, one GUST:surface line per hour, same message
    description and grid, same cells, and the pull's own read and row functions give a full set. Prints counts only."""
    if why := on_main.problem():
        raise SystemExit(f"REFUSED, no layout: {why}")
    why = prereg_problems()
    if why:  # the rules count this step as the start of their freeze
        raise SystemExit("REFUSED, no layout: " + "; ".join(why))
    hours, want = SOURCES["hrrr"]["hours"], None
    lines, ok = [], True
    point = resort_point()  # never a pool station: this mode runs before the rules are final
    for stamp in (LAYOUT_RUNS["reference"], *LAYOUT_RUNS["new"]):
        t0 = time.time()
        try:
            cycle = datetime.strptime(stamp, "%Y%m%d%H").replace(tzinfo=timezone.utc)
            refs = locate("hrrr", cycle, hours)
            gone = [h for h in hours if refs[h] is None]
            if gone:
                raise RuntimeError(f"no file for f{gone}")
            keys = [message_keys(refs[h]) for h in hours]
            pts = grid_points("hrrr", refs[hours[0]], point)
            rows, holes = rows_of("hrrr", cycle, read_points("hrrr", refs, pts), pts, iso(cycle), "layout")
            got = (keys[0], pts)
            want = want or got
            same = all(k == keys[0] for k in keys) and got == want
            full = len(rows) == len(hours) * len(point) and not holes
            ok &= same and full
            lines.append(f"hrrr {stamp}: {len(hours) - len(gone)}/{len(hours)} hours, {len(rows)} rows, {len(holes)} gaps, "
                         f"field and grid {'same as reference' if same else 'DIFFER: ' + str(keys[0])}, "
                         f"{'PASS' if same and full else 'FAIL'}, {time.time() - t0:.0f} s")
            if stamp == LAYOUT_RUNS["reference"]:
                lines.append(f"  reference field: {keys[0]}")
        except Exception as e:
            ok = False
            lines.append(f"hrrr {stamp}: FAIL {e}")
        log(lines[-1])
    lines.append("LAYOUT CHECK PASSED" if ok else "LAYOUT CHECK FAILED: do not run the pull")
    report("station-gust layout check of the added HRRR winters", lines)
    return 0 if ok else 1


# ---------------------------------------------------------------- positions (metadata and model terrain only)
def candidate_positions() -> dict[str, list[tuple[str, float, float]]]:
    """station_id -> [(where the position comes from, lat, lon)], the config's first. Station metadata only: no reading."""
    listed = json.loads((ROOT / "src/data/wind-stations.json").read_text())
    out = {}
    for sid, la, lo in STATIONS:
        short = sid.split(":")[1]
        out[sid] = [("config (the rules file)", la, lo)]
        repo = next((s for part in ("nws", "iem") for ss in listed[part].values() for s in ss
                     if s["id"] == short and "lat" in s), None)
        if repo:
            out[sid].append(("repo src/data/wind-stations.json", repo["lat"], repo["lon"]))
        code = short[1:]  # IEM drops the K of these
        try:
            meta = json.loads(http(f"https://mesonet.agron.iastate.edu/api/1/station/{code}.json", retries=4).decode())
            hit = next(x for x in meta["data"] if x["network"] == "CO_ASOS")
            out[sid].append((f"IEM station metadata {code} (CO_ASOS)", float(hit.get("latitude", hit.get("lat"))),
                             float(hit.get("longitude", hit.get("lon")))))
        except Exception as e:
            out[sid].append((f"IEM station metadata {code}: NOT READ ({str(e)[:100]})", None, None))
    return out


def terrain_ref(model: str, cycle: datetime, lead: int):
    """The model's own surface height in the same file as the gust, or None when the file has none."""
    if model == "hrrr":
        url = hrrr_url(cycle, lead)
        idx = parse_noaa_idx(http(url + ".idx").decode())
        hit = [(e["start"], e["end"]) for e in idx if (e["var"], e["level"]) == ("HGT", "surface")]
    else:
        url = nbm.list_leads(cycle)[lead]
        idx = nbm.parse_idx(nbm.http(f"{nbm.BUCKET_URL}/{url}.idx").decode())
        hit = [(a, b) for a, b, v, level, _ in idx if v in ("HGT", "DIST") and level == "surface"]
        log(f"  nbm lines that could be terrain: {[(v, lv) for _, _, v, lv, _ in idx if v in ('HGT', 'DIST', 'OROG')]}")
    return (url, hit[0]) if len(hit) == 1 else None


def edge_m(lat: np.ndarray, lon: np.ndarray, cell: int, la: float, lo: float) -> float:
    """Distance in m from (la, lo), whose nearest grid point is cell, to the edge of that cell: the closest of the lines
    half way between cell and any point around it. From the file's own grid points, on a flat local plane."""
    lon = np.where(lon > 180, lon - 360, lon)
    box = np.where((np.abs(lat - la) < 0.1) & (np.abs(lon - lo) < 0.15))[0]
    k = 6371000 * math.pi / 180
    x, y = (lon[box] - lo) * k * math.cos(math.radians(la)), (lat[box] - la) * k
    c = int(np.where(box == cell)[0][0])
    d2, apart = x * x + y * y, np.hypot(x - x[c], y - y[c])
    other = apart > 0
    return float(np.min((d2[other] - d2[c]) / (2 * apart[other])))


def grid_arrays(model: str, ref) -> tuple[np.ndarray, np.ndarray]:
    url, (start, end) = ref
    if model == "hrrr":
        return grid_from(get_range(url, start, end))
    return grid_from(nbm.http(f"{nbm.BUCKET_URL}/{url}", headers={"Range": f"bytes={start}-{end if end is not None else ''}"}))


def positions(work: Path) -> int:
    cands = candidate_positions()
    asked = [{"id": f"{sid}|{n}", "latlon": [la, lo]} for sid, cs in cands.items() for n, (_, la, lo) in enumerate(cs) if la is not None]
    lines = []
    for model in ("hrrr", "nbm"):
        cycle = datetime.strptime(CHECK["hrrr"][0], "%Y%m%d%H").replace(tzinfo=timezone.utc)
        lead = SOURCES[model]["hours"][0]
        ref = locate(model, cycle, [lead])[lead]
        pts = grid_points(model, ref, asked)
        lats, lons = grid_arrays(model, ref)
        ground = terrain_ref(model, cycle, lead)
        height = None if ground is None else np.asarray(field(model, ground), dtype=float)
        lines.append(f"{model}: run {cycle:%Y-%m-%d %H}z, terrain " + ("from the same file" if ground else "NOT IN THIS FILE"))
        for sid, cs in cands.items():
            lines.append(f"  {sid}")
            for n, (where, la, lo) in enumerate(cs):
                if la is None:
                    lines.append(f"    {where}")
                    continue
                cell, glat, glon = pts[f"{sid}|{n}"]
                h = "not available" if height is None else f"{height[cell]:.0f} m"
                lines.append(f"    {la:.4f},{lo:.4f} [{where}] {km(cs[0][1], cs[0][2], la, lo):.2f} km from the first; cell {cell} at "
                             f"{glat:.4f},{glon:.4f}, {km(la, lo, glat, glon):.2f} km away, "
                             f"cell edge {edge_m(lats, lons, cell, la, lo):.0f} m, model terrain {h}")
    report("station positions and grid cells (no readings)", lines)
    return 0


def report(title: str, lines: list[str]) -> None:
    text = "\n".join([title] + [f"  {l}" for l in lines])
    log("\n" + text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### {title}\n\n```\n{text}\n```\n")


def main(a: list[str]) -> int:
    if len(a) < 2 or a[1] not in ("pull", "check", "positions", "layout"):
        print(__doc__)
        return 2
    work = Path(a[0])
    work.mkdir(parents=True, exist_ok=True)
    if a[1] == "check":
        return check(work)
    if a[1] == "layout":
        return layout(work)
    if a[1] == "positions":
        return positions(work)
    model = a[a.index("--model") + 1] if "--model" in a else "all"
    if model != "all" and model not in SOURCES:
        log(f"unknown model {model}")
        return 2
    limit = int(a[a.index("--limit") + 1]) if "--limit" in a else 0
    return pull(work, list(SOURCES) if model == "all" else [model], "--dry-run" in a, limit)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
