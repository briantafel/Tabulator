#!/usr/bin/env python3
"""NOAA National Blend of Models (NBM) at our resort points: the US baseline.

    python3 scripts/archive/nbm.py <workDir> [--dry-run] [--cycle YYYYMMDDHH]

Added 2026-11-11 (claude/lean-data-plan.md, Phase 1). NBM is NOAA's own
bias-corrected, calibrated blend of ~30 models. It is the bar Tabulator has to
beat at US resorts, and also an input. Read from NOAA's free AWS bucket
(noaa-nbm-grib2-pds, NOAA open data, no restrictions; attribution "NOAA
National Blend of Models"). Only the GRIB messages we need are downloaded,
by byte range from each file's .idx.

CONUS 2.5 km grid: US resorts, and southern Canada where the grid reaches
(each resort uses the nearest grid point within MAX_KM). Cycles 00z and 12z,
so 6-hour blocks align with the other sources; the log reports each cycle's
last lead.

Rows: 6-hour blocks aligned to 00/06/12/18 UTC (source "nbm", model "nbm"):
  precip          APCP 6 h accumulation (mm), deterministic (no prob/std lines)
  snow            ASNOW 6 h accumulation (m → cm), NBM's own snow-to-liquid
  temp_min/max    from 2 m TMP at the block's available instants (°C)
  wind_speed_max  from 10 m WIND at the block's instants (km/h)
  snow_level_min/max  NBM's calibrated snow level at the block's instants (m
                  above sea level). Added 2026-11-11 (claude/upper-air-plan.md):
                  the US bar for our own per-tier snow line.
  slr_mean        NBM's snow-to-liquid ratio at the block's instants, when the
                  inventory carries it (benchmark for our SLR model).
The snow-level and SLR idx names were not checked from the sandbox (NOAA's
bucket is unreachable there), so they are matched by pattern (SNOW_LEVEL_RE,
SLR_RE). If a cycle has no snow level, its other rows are still archived, the
inventory lines that look related are printed, and the run FAILS so it is
seen (missing is not zero, and failures are loud).
GUSTS (2026-12-23): a second pass, after the rows above, archives gust_max
(km/h) = the highest of the 10 m GUST instants inside the block (same instants
as wind_speed_max; the ens std dev line is skipped). Own files (run_id
…-nbmgust-…, which nbm_snowline.py's "-nbm-" glob does not match) and own
markers nbm/done/gust-nbm-<cycle>.json, so a gust failure never costs or repeats
the other rows; it fails the run and is retried. Same source, model, tier and
parser_version as the other rows. Live cycles from GUST_SINCE.
History: --range … --gust-only (workflow gust-backfill.yml) collects only the
gusts, run_id bf-nbmgust-<cycle>-<run>, same markers as live; it writes no
month markers and no other variable. A cycle NOAA does not have is a recorded
gap. Prints BACKFILL COMPLETE when nothing in the range is left.

issued_at is the exact cycle time. A block without its 6 h APCP is not
written: missing is not zero. Done markers in the bucket (nbm/done/) make
each run collect only new cycles. NBM history on AWS goes back to 2020, so
this can be backfilled later.

BACKFILL (2026-11-24, plan-near-term-models step 3; workflow nbm-backfill.yml):
    python3 scripts/archive/nbm.py <workDir> --range 20260101-20260131[,…] [--hours 0,12] [--dry-run]
Same collector, same parser (nbm-3), same tier handling (mid, nearest grid point), same resort list. Differences:
  - run_id is "bf-nbm-<cycle>-<github run>" (the dictionary's convention for backfills), so history is told apart from
    live rows without a new column; issued_at is still the real cycle time, valid_start/valid_end the real period.
  - A cycle NOAA does not have is a recorded GAP (marker with "missing"), never filled and never zeros.
  - Values are bound-checked against PLAUSIBLE plus a unit check (snow cm vs liquid mm, wind, temperature means); a failure
    is loud (exit 1, nothing from that cycle archived) and stops the chain.
  - Old cycles without a snow level are archived and counted in the report (WARNING), not a chain-stopper.
  - Per-cycle markers are the live ones (nbm/done/nbm-<yyyymmddhh>.json), so live and backfill never double-archive. When
    every wanted cycle of a month is marked, nbm/done/bf-month-<yyyy-mm>.json records it (cycles, gaps, rows).
  - Prints BACKFILL COMPLETE when nothing in the ranges is left.
"""
from __future__ import annotations

import gzip
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from regional_eps import grib_messages  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
BUCKET_URL = "https://noaa-nbm-grib2-pds.s3.amazonaws.com"
UA = "tabulator-archive/1.0 (+https://github.com/briantafel/tabulator)"
PARSER_VERSION = "nbm-3"  # 2: snow level, SLR. 3: odd grid rows read in the right order (nbm-1/2 wrong for ~half the resorts)
SOURCE = "nbm"
GUST_SINCE = datetime(2026, 12, 23, 0, tzinfo=timezone.utc)  # first cycle whose gusts are archived
# All four cycles (2026-11-23, plan-near-term-models step 3): 06z and 18z reach f264 like 00z/12z (probe 11-23), and their
# 6-hour accumulations also end on 00/06/12/18 UTC. A row's cycle is its issued_at (and run_id), so scoring can split by cycle;
# parser version rules are unchanged. The log reports each cycle's last lead (extended range check).
CYCLES = (0, 6, 12, 18)


def candidate_cycles(now: datetime, six_hourly: bool = False, lag_h: int = 3, span_h: int = 48) -> list[datetime]:
    """Newest first: cycles at least `lag_h` old, within `span_h`. 00z/12z only unless six_hourly (terrain map switch)."""
    step = 6 if six_hourly else 12
    t = (now - timedelta(hours=lag_h)).replace(minute=0, second=0, microsecond=0)
    t = t.replace(hour=t.hour - t.hour % step)
    return [t - timedelta(hours=step * i) for i in range(span_h // step)]


def six_hourly_map_enabled(flags_path: str | None = None) -> bool:
    """public/flags.json `terrain.freshCycle` == "on": the terrain map may use 06z/18z NBM cycles. Missing or broken = off."""
    import json as _json
    path = flags_path or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "public", "flags.json")
    try:
        return _json.load(open(path)).get("terrain.freshCycle") == "on"
    except Exception:
        return False
MAX_KM = 3.0
BLOCK_H = 6
TIME_LIMIT_S = 50 * 60
PLAUSIBLE = {"precip": (0, 300), "snow": (0, 400), "temp_min": (-60, 45), "temp_max": (-60, 45),
             "wind_speed_max": (0, 400), "snow_level_min": (-500, 6500), "snow_level_max": (-500, 6500),
             "slr_mean": (0, 60), "gust_max": (0, 500)}
SNOW_LEVEL_RE = re.compile(r"SNOWLVL|SNOLVL|snow level", re.I)
SLR_RE = re.compile(r"^(SNOWLR|SLR|SNOWLIQR)$", re.I)
DISCOVER_RE = re.compile(r"SNOW|LVL|SLR|RATIO|WBZ|0C|isotherm", re.I)


BF_HOURS = (0, 12)
# Unit/range guard for backfills (on top of PLAUSIBLE): whole-cycle means that only a unit or parser slip can push outside.
BF_MEAN_BOUNDS = {"temp_max": (-35, 30), "temp_min": (-40, 25), "wind_speed_max": (2, 120), "precip": (0, 15)}
GUST_MEAN_BOUNDS = (5, 150)  # km/h, whole-cycle mean of a backfilled cycle
BF_MAX_SNOW_PER_MM = 40.0  # cm of snow per mm of liquid in a block; 40 cm/mm would be a 400:1 ratio


def range_cycles(spec: str, hours=BF_HOURS) -> list[datetime]:
    """'20241101-20250430,20251101-20260430' → every wanted cycle in those days, newest first."""
    out = set()
    for part in spec.split(","):
        a, b = (datetime.strptime(x, "%Y%m%d").replace(tzinfo=timezone.utc) for x in part.split("-"))
        if b < a:
            raise SystemExit(f"bad range {part}")
        d = a
        while d <= b:
            out.update(d.replace(hour=h) for h in hours)
            d += timedelta(days=1)
    return sorted(out, reverse=True)


def check_units_backfill(rows: list[dict]) -> None:
    """Stricter than check_plausible: a whole cycle's means, and snow cm vs liquid mm per block. Raises, so nothing is archived."""
    by: dict[str, list[float]] = {}
    for r in rows:
        by.setdefault(r["variable"], []).append(r["value"])
    bad = []
    for var, (lo, hi) in BF_MEAN_BOUNDS.items():
        v = by.get(var)
        if not v:
            if var in ("precip", "temp_max"):
                bad.append(f"{var}: no rows")
            continue
        m = sum(v) / len(v)
        if not lo <= m <= hi:
            bad.append(f"{var} cycle mean {m:.2f} outside {lo}..{hi} (unit slip?)")
    liquid = {(r["resort_id"], r["valid_start"]): r["value"] for r in rows if r["variable"] == "precip"}
    over = [(k, r["value"], liquid[k]) for r in rows if r["variable"] == "snow"
            for k in [(r["resort_id"], r["valid_start"])] if k in liquid and liquid[k] > 0.5 and r["value"] / liquid[k] > BF_MAX_SNOW_PER_MM]
    if over:
        bad.append(f"{len(over)} blocks with snow/liquid > {BF_MAX_SNOW_PER_MM:.0f} cm per mm, e.g. {over[0]}")
    if bad:
        raise RuntimeError("unit check failed — not archived: " + "; ".join(bad))


def month_marker_check(done: set[str], wanted: list[datetime]) -> dict[str, list[datetime]]:
    """Months (yyyy-mm) whose wanted cycles are ALL marked done → the cycles."""
    by: dict[str, list[datetime]] = {}
    for c in wanted:
        by.setdefault(f"{c:%Y-%m}", []).append(c)
    return {m: cs for m, cs in by.items() if all(f"nbm-{c:%Y%m%d%H}" in done for c in cs)}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def iso(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def http(url: str, headers: dict | None = None, retries: int = 3, timeout: int = 60) -> bytes:
    last = None
    for attempt in range(retries + 1):
        if attempt:
            time.sleep(5 * attempt)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                raise
            last = e
        except Exception as e:
            last = e
    raise RuntimeError(f"{url}: {last}")


def list_leads(cycle: datetime) -> dict[int, str]:
    """lead hour → grib key for one cycle's CONUS core files."""
    prefix = f"blend.{cycle:%Y%m%d}/{cycle:%H}/core/"
    out, token = {}, None
    while True:
        q = f"?list-type=2&prefix={prefix}&max-keys=1000" + (f"&continuation-token={urllib.request.quote(token)}" if token else "")
        xml = http(BUCKET_URL + "/" + q).decode()
        for key in re.findall(r"<Key>([^<]+)</Key>", xml):
            m = re.search(r"core\.f(\d{3})\.co\.grib2$", key)
            if m:
                out[int(m.group(1))] = key
        nxt = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", xml)
        if not nxt:
            return out
        token = nxt.group(1)


def parse_idx(text: str) -> list[tuple[int, int | None, str, str, str]]:
    """(offset, end, var, level, fcst) for DETERMINISTIC lines only. Lines with
    extra fields ("prob >0.254", "ens std dev", percentiles) are skipped."""
    lines = [l for l in text.strip().splitlines() if l]
    rows = []
    for i, line in enumerate(lines):
        f = line.split(":")
        start = int(f[1])
        end = int(lines[i + 1].split(":")[1]) - 1 if i + 1 < len(lines) else None
        extra = [x for x in f[6:] if x.strip()]
        if extra:
            continue
        rows.append((start, end, f[3], f[4], f[5]))
    return rows


def pick(idx, var: str, level: str, fcst: str):
    for start, end, v, lv, fc in idx:
        if v == var and lv == level and fc == fcst:
            return start, end
    return None


def pick_like(idx, var_re: re.Pattern, fcst: str):
    """First deterministic message whose variable or level matches var_re at an
    instant forecast hour (NBM names for snow level / SLR, unverified)."""
    for start, end, v, lv, fc in idx:
        if fc == fcst and (var_re.search(v) or var_re.search(lv)):
            return start, end
    return None


def related_lines(idx) -> list[str]:
    return sorted({f"{v}:{lv}" for _, _, v, lv, _ in idx if DISCOVER_RE.search(v) or DISCOVER_RE.search(lv)})


def fetch_field(key: str, rng) -> np.ndarray:
    start, end = rng
    hdr = {"Range": f"bytes={start}-{end}" if end is not None else f"bytes={start}-"}
    raw = http(f"{BUCKET_URL}/{key}", headers=hdr)
    for _, vals in grib_messages(raw):
        return np.asarray(vals)
    raise RuntimeError(f"no GRIB message in {key} bytes {start}-{end}")


def grid_points(key: str, rng, resorts: list[dict]) -> dict[str, int]:
    import eccodes
    import tempfile
    start, end = rng
    raw = http(f"{BUCKET_URL}/{key}", headers={"Range": f"bytes={start}-{end}"})
    with tempfile.NamedTemporaryFile(suffix=".grib2") as f:
        f.write(raw)
        f.flush()
        with open(f.name, "rb") as fh:
            gid = eccodes.codes_grib_new_from_file(fh)
            lat = np.asarray(eccodes.codes_get_array(gid, "latitudes"))
            lon = np.asarray(eccodes.codes_get_array(gid, "longitudes"))
            eccodes.codes_release(gid)
    lon = np.where(lon > 180, lon - 360, lon)
    out = {}
    for r in resorts:
        la, lo = r["latlon"]
        if not (lat.min() - 0.5 <= la <= lat.max() + 0.5 and lon.min() - 0.5 <= lo <= lon.max() + 0.5):
            continue
        box = np.where((np.abs(lat - la) < 0.1) & (np.abs(lon - lo) < 0.15))[0]
        if not len(box):
            continue
        p, q = math.radians(la), math.radians(lo)
        d = 2 * 6371 * np.arcsin(np.sqrt(np.sin((np.radians(lat[box]) - p) / 2) ** 2 +
                                         math.cos(p) * np.cos(np.radians(lat[box])) * np.sin((np.radians(lon[box]) - q) / 2) ** 2))
        i = int(np.argmin(d))
        if d[i] <= MAX_KM:
            out[r["id"]] = (int(box[i]), float(lat[box[i]]), float(lon[box[i]]))
    return out


def collect_cycle(cycle: datetime, resorts: list[dict], fetched_at: str, run_id: str) -> list[dict]:
    leads = list_leads(cycle)
    if not leads:
        raise FileNotFoundError("cycle not on the bucket yet")
    last = max(leads)
    log(f"  cycle {cycle:%Y-%m-%d %H}z: {len(leads)} lead files, last f{last:03d}")
    # The hours we need: every 3 h (instants for temp/wind) and every 6 h (accumulations).
    want = [l for l in sorted(leads) if l >= 1 and (l % 3 == 0)]
    discovery: list[str] = []

    def job(lead):
        key = leads[lead]
        idx = parse_idx(http(f"{BUCKET_URL}/{key}.idx").decode())
        got = {}
        for name, rx in (("snowlvl", SNOW_LEVEL_RE), ("slr", SLR_RE)):
            rng = pick_like(idx, rx, f"{lead} hour fcst")
            if rng:
                got[name] = (key, rng)
        if lead == 24:
            discovery.extend(related_lines(idx))
        for name, var, level, fc in (("tmp", "TMP", "2 m above ground", f"{lead} hour fcst"),
                                     ("wind", "WIND", "10 m above ground", f"{lead} hour fcst"),
                                     ("apcp", "APCP", "surface", f"{lead - 6}-{lead} hour acc fcst"),
                                     ("asnow", "ASNOW", "surface", f"{lead - 6}-{lead} hour acc fcst")):
            if name in ("apcp", "asnow") and lead % 6:
                continue
            rng = pick(idx, var, level, fc)
            if rng:
                got[name] = (key, rng)
        return lead, got

    with ThreadPoolExecutor(max_workers=8) as pool:
        index = dict(pool.map(job, want))
    first = next((g["tmp"] for _, g in sorted(index.items()) if "tmp" in g), None)
    if not first:
        raise RuntimeError("no 2 m temperature found in any .idx — the inventory format may have changed")
    pts = grid_points(*first, resorts)
    if not pts:
        raise RuntimeError("no resort inside the NBM CONUS grid")
    ids = list(pts)
    cells = np.array([pts[i][0] for i in ids])
    log(f"  {len(ids)} resorts on the grid")

    def fetch(item):
        lead, name, (key, rng) = item
        return lead, name, fetch_field(key, rng)[cells]

    items = [(lead, name, kr) for lead, g in index.items() for name, kr in g.items()]
    vals: dict[int, dict[str, np.ndarray]] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        for lead, name, arr in pool.map(fetch, items):
            vals.setdefault(lead, {})[name] = arr
    log(f"  fetched {len(items)} fields")

    rows = []
    for lead in sorted(vals):
        if lead % 6 or "apcp" not in vals[lead]:
            continue
        end = cycle + timedelta(hours=lead)
        start = end - timedelta(hours=BLOCK_H)
        if start.hour % BLOCK_H:
            continue
        inst = [vals[l] for l in vals if lead - 6 < l <= lead]
        out = {"precip": (vals[lead]["apcp"], "mm")}
        if "asnow" in vals[lead]:
            out["snow"] = (vals[lead]["asnow"] * 100.0, "cm")
        t = [v["tmp"] - 273.15 for v in inst if "tmp" in v]
        if t:
            out["temp_min"] = (np.min(t, axis=0), "C")
            out["temp_max"] = (np.max(t, axis=0), "C")
        w = [v["wind"] * 3.6 for v in inst if "wind" in v]
        if w:
            out["wind_speed_max"] = (np.max(w, axis=0), "km/h")
        sl = [v["snowlvl"] for v in inst if "snowlvl" in v]
        if sl:
            sl = np.where(np.asarray(sl) > 1e19, np.nan, np.asarray(sl))  # GRIB missing → NaN, dropped below
            out["snow_level_min"] = (np.nanmin(sl, axis=0), "m")
            out["snow_level_max"] = (np.nanmax(sl, axis=0), "m")
        r = [v["slr"] for v in inst if "slr" in v]
        if r:
            r = np.where(np.asarray(r) > 1e19, np.nan, np.asarray(r))
            out["slr_mean"] = (np.nanmean(r, axis=0), "ratio")
        for variable, (arr, unit) in out.items():
            for k, rid in enumerate(ids):
                v = float(arr[k])
                if not math.isfinite(v) or v > 1e19:  # GRIB missing value
                    continue
                rows.append({
                    "source": SOURCE, "kind": "forecast", "resort_id": rid, "tier": "mid", "elevation_m": None,
                    "lat": round(pts[rid][1], 4), "lon": round(pts[rid][2], 4), "station_id": None,
                    "issued_at": iso(cycle), "fetched_at": fetched_at, "valid_start": iso(start), "valid_end": iso(end),
                    "period_label": None, "variable": variable, "value": round(v, 2), "value_text": None, "unit": unit,
                    "model": "nbm", "member": None, "run_id": run_id, "parser_version": PARSER_VERSION,
                })
    have = {r["variable"] for r in rows}
    if not {"snow_level_min", "snow_level_max"} & have:
        log("  inventory lines that look related (f024): " + (", ".join(discovery) or "none"))
        raise MissingSnowLevel(rows)
    if "slr_mean" not in have:
        log("  note: no snow-to-liquid ratio in this cycle's inventory (optional)")
    return rows


class MissingSnowLevel(Exception):
    """The cycle's rows are fine but NBM's snow level wasn't found. The rows are
    archived and the run still fails, so the name can be fixed."""
    def __init__(self, rows):
        super().__init__("no snow level in the NBM inventory (see the related lines above); other variables archived")
        self.rows = rows


def gust_blocks(cycle: datetime, vals: dict[int, np.ndarray]):
    """lead → gust in m/s at the resorts. → (start, end, gust_max km/h) per 6 h block ending at a lead we have."""
    out = []
    for lead in sorted(vals):
        end = cycle + timedelta(hours=lead)
        start = end - timedelta(hours=BLOCK_H)
        if lead % BLOCK_H or start.hour % BLOCK_H:
            continue
        inst = np.asarray([vals[l] for l in vals if lead - BLOCK_H < l <= lead], dtype=float)
        inst = np.where(np.abs(inst) > 1e19, np.nan, inst) * 3.6
        top = np.where(np.isfinite(inst).all(axis=0), np.max(inst, axis=0), np.nan)  # one instant missing → no value
        out.append((start, end, top))
    return out


def collect_gust(cycle: datetime, resorts: list[dict], fetched_at: str, run_id: str) -> list[dict]:
    leads = list_leads(cycle)
    if not leads:
        raise FileNotFoundError("cycle not on the bucket yet")
    want = [l for l in sorted(leads) if l >= 1 and l % 3 == 0]  # the same instants as temp and wind

    def job(lead):
        key = leads[lead]
        return lead, key, pick(parse_idx(http(f"{BUCKET_URL}/{key}.idx").decode()), "GUST", "10 m above ground", f"{lead} hour fcst")

    with ThreadPoolExecutor(max_workers=8) as pool:
        found = list(pool.map(job, want))
    lacking = [l for l, _, rng in found if not rng]
    if lacking or not found:
        raise RuntimeError(f"no 10 m GUST line in the .idx at {', '.join(f'f{l:03d}' for l in lacking[:8]) or 'any lead'} "
                           f"({len(lacking)} of {len(found)} leads); nothing archived")
    pts = grid_points(found[0][1], found[0][2], resorts)
    if not pts:
        raise RuntimeError("no resort inside the NBM CONUS grid")
    ids = list(pts)
    cells = np.array([pts[i][0] for i in ids])
    with ThreadPoolExecutor(max_workers=8) as pool:
        vals = dict(pool.map(lambda f: (f[0], fetch_field(f[1], f[2])[cells]), found))
    rows = []
    for start, end, top in gust_blocks(cycle, vals):
        for k, rid in enumerate(ids):
            v = float(top[k])
            if not math.isfinite(v):
                continue
            rows.append({
                "source": SOURCE, "kind": "forecast", "resort_id": rid, "tier": "mid", "elevation_m": None,
                "lat": round(pts[rid][1], 4), "lon": round(pts[rid][2], 4), "station_id": None,
                "issued_at": iso(cycle), "fetched_at": fetched_at, "valid_start": iso(start), "valid_end": iso(end),
                "period_label": None, "variable": "gust_max", "value": round(v, 2), "value_text": None, "unit": "km/h",
                "model": "nbm", "member": None, "run_id": run_id, "parser_version": PARSER_VERSION,
            })
    if not rows:
        raise RuntimeError("no gust rows built")
    return rows


def archive_gust(cycle: datetime, resorts: list[dict], fetched_at: str, gh: str, work: Path, dry: bool,
                 backfill: bool = False) -> int:
    """Collect, convert, upload, then mark. Returns the row count; any failure raises and leaves no marker."""
    run_id = f"bf-nbmgust-{cycle:%Y%m%d%H}-{gh}" if backfill else f"{cycle:%Y-%m-%dT%H%M}Z-nbmgust-{gh}"
    rows = collect_gust(cycle, resorts, fetched_at, run_id)
    check_plausible(rows)
    mean = sum(r["value"] for r in rows) / len(rows)
    if backfill and not GUST_MEAN_BOUNDS[0] <= mean <= GUST_MEAN_BOUNDS[1]:
        raise RuntimeError(f"unit check failed — not archived: gust_max cycle mean {mean:.2f} km/h outside {GUST_MEAN_BOUNDS}")
    d = work / run_id
    (d / "rows").mkdir(parents=True, exist_ok=True)
    with gzip.open(d / "rows" / f"{SOURCE}.ndjson.gz", "wt") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    subprocess.run([sys.executable, str(ROOT / "scripts/archive/to_parquet.py"), str(d / "rows"), str(d / "up/archive"),
                    run_id, cycle.strftime("%Y-%m")], check=True)
    if not dry:
        b = os.environ["R2_BUCKET"]
        r = bucket("cp", str(d / "up"), f"s3://{b}/", "--recursive")
        if r.returncode:
            raise RuntimeError(f"upload failed: {r.stderr[-300:]}")
        (d / "done.json").write_text(json.dumps({"cycle": iso(cycle), "rows": len(rows), "run_id": run_id}))
        r = bucket("cp", str(d / "done.json"), f"s3://{b}/nbm/done/gust-nbm-{cycle:%Y%m%d%H}.json")
        if r.returncode:
            raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")
    return len(rows)


def check_plausible(rows: list[dict]) -> None:
    by: dict[str, list[float]] = {}
    for r in rows:
        by.setdefault(r["variable"], []).append(r["value"])
    bad = []
    for var, vals in sorted(by.items()):
        lo, hi = min(vals), max(vals)
        log(f"    {var}: min {lo:.2f} max {hi:.2f} mean {sum(vals) / len(vals):.2f} ({len(vals)})")
        b = PLAUSIBLE.get(var)
        if b and (lo < b[0] or hi > b[1]):
            bad.append(f"{var} outside {b} (min {lo:.2f}, max {hi:.2f})")
    if bad:
        raise RuntimeError("implausible values — not archived: " + "; ".join(bad))


def bucket(*args: str) -> subprocess.CompletedProcess:
    endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    return subprocess.run(["aws", "s3", *args, "--endpoint-url", endpoint] + ([] if args[:1] == ("ls",) else ["--only-show-errors"]), capture_output=True, text=True)


def main() -> int:
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        return 2
    work, dry = Path(a[0]), "--dry-run" in a
    started = time.time()
    resorts = [r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"] if r.get("latlon") or r.get("nws")]
    for r in resorts:
        r["latlon"] = r.get("latlon") or r.get("nws")
    resorts = [r for r in resorts if 15 < r["latlon"][0] < 60 and -140 < r["latlon"][1] < -50]  # North America only
    done = set()
    if os.environ.get("R2_BUCKET"):
        r = bucket("ls", f"s3://{os.environ['R2_BUCKET']}/nbm/done/")
        # 2026-11-11: this listing passed --only-show-errors, which `aws s3 ls` rejects, so it
        # returned nothing and every run re-collected (and re-archived) everything. `ls` of an
        # empty prefix exits 1 with no stderr; anything else is a real failure.
        if r.returncode and (r.returncode != 1 or r.stderr.strip()):
            raise RuntimeError(f"listing done markers failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
        done = {l.split()[-1][:-5] for l in r.stdout.splitlines() if l.strip().endswith(".json")}
    now = datetime.now(timezone.utc)
    backfill = "--range" in a
    gust_only = "--gust-only" in a
    if gust_only and not backfill:
        raise SystemExit("--gust-only is the history backfill: it needs --range")
    if backfill:
        hrs = tuple(int(x) for x in a[a.index("--hours") + 1].split(",")) if "--hours" in a else BF_HOURS
        cands = [c for c in range_cycles(a[a.index("--range") + 1], hrs) if now - c > timedelta(days=3)]
    elif "--cycle" in a:
        c = a[a.index("--cycle") + 1]
        cands = [datetime.strptime(c, "%Y%m%d%H").replace(tzinfo=timezone.utc)]
    else:
        cands = sorted({datetime(d.year, d.month, d.day, h, tzinfo=timezone.utc)
                        for d in (now - timedelta(days=i) for i in range(3)) for h in CYCLES}, reverse=True)
        cands = [c for c in cands if timedelta(hours=3) < now - c < timedelta(days=3)]
    gh = os.environ.get("GITHUB_RUN_ID", "local")
    fetched_at = iso(now)
    ok, waiting, failures, gaps, no_snowlvl = [], [], [], [], []
    done_rows: dict[str, int] = {}
    collected: set[str] = set()   # cycles whose main rows were built in this run (a dry run marks nothing)
    for cycle in [] if gust_only else cands:
        key = f"nbm-{cycle:%Y%m%d%H}"
        if key in done:
            continue
        if time.time() - started > TIME_LIMIT_S:
            waiting.append(f"{key}: time limit")
            continue
        t = time.time()
        try:
            run_id = f"bf-nbm-{cycle:%Y%m%d%H}-{gh}" if backfill else f"{cycle:%Y-%m-%dT%H%M}Z-nbm-{gh}"
            soft = None
            try:
                rows = collect_cycle(cycle, resorts, fetched_at, run_id)
            except MissingSnowLevel as e:
                rows, soft = e.rows, str(e)
            if not rows:
                raise RuntimeError("no rows built")
            check_plausible(rows)
            if backfill:
                check_units_backfill(rows)
            d = work / run_id
            (d / "rows").mkdir(parents=True, exist_ok=True)
            with gzip.open(d / "rows" / f"{SOURCE}.ndjson.gz", "wt") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            subprocess.run([sys.executable, str(ROOT / "scripts/archive/to_parquet.py"), str(d / "rows"), str(d / "up/archive"),
                            run_id, cycle.strftime("%Y-%m")], check=True)
            if not dry:
                b = os.environ["R2_BUCKET"]
                r = bucket("cp", str(d / "up"), f"s3://{b}/", "--recursive")
                if r.returncode:
                    raise RuntimeError(f"upload failed: {r.stderr[-300:]}")
                (d / "done.json").write_text(json.dumps({"cycle": iso(cycle), "rows": len(rows), "run_id": run_id}))
                r = bucket("cp", str(d / "done.json"), f"s3://{b}/nbm/done/{key}.json")
                if r.returncode:
                    raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")
            ok.append(f"{key}: {len(rows)} rows" + (" (dry run)" if dry else ""))
            collected.add(key)
            if not dry:
                done.add(key)
                done_rows[key] = len(rows)
            if soft and backfill:
                no_snowlvl.append(key)
                log(f"::warning::{key}: {soft}")
            elif soft:
                failures.append(f"{key}: {soft}")
            log(f"  ✓ {key}: {len(rows)} rows in {time.time() - t:.0f} s")
        except FileNotFoundError as e:
            if backfill and not dry:
                # A past cycle NOAA does not have will never appear: record the gap (a marker, no rows) so the backfill
                # can finish. Missing is not zero: nothing is filled in.
                m = work / f"{key}.missing.json"
                m.parent.mkdir(parents=True, exist_ok=True)
                m.write_text(json.dumps({"cycle": iso(cycle), "missing": str(e)}))
                r = bucket("cp", str(m), f"s3://{os.environ['R2_BUCKET']}/nbm/done/{key}.json")
                if r.returncode:
                    raise RuntimeError(f"gap marker upload failed: {r.stderr[-300:]}")
                gaps.append(key)
                done.add(key)
                ok.append(f"{key}: NOT ON AWS — recorded as a gap")
                log(f"::warning::{key} not on the bucket: recorded as a gap")
            else:
                waiting.append(f"{key}: not on the bucket yet")
        except Exception as e:
            failures.append(f"{key}: {e}")
            log(f"  ✗ {key}: {e}")
    # Gusts, after the main rows so they never delay them. Live: only for cycles whose main rows exist.
    gust_done = 0
    for cycle in cands if gust_only or not backfill else []:
        key = f"nbm-{cycle:%Y%m%d%H}"
        if f"gust-{key}" in done:
            continue
        if not gust_only and (not (key in done or key in collected) or (cycle < GUST_SINCE and "--cycle" not in a)):
            continue
        if time.time() - started > TIME_LIMIT_S:
            waiting.append(f"gust-{key}: time limit")
            continue
        t = time.time()
        try:
            n = archive_gust(cycle, resorts, fetched_at, gh, work, dry, backfill=gust_only)
            gust_done += 1
            ok.append(f"gust-{key}: {n} rows" + (" (dry run)" if dry else ""))
            log(f"  ✓ gust-{key}: {n} rows in {time.time() - t:.0f} s")
        except FileNotFoundError as e:
            if gust_only and not dry:   # a past cycle NOAA does not have: a recorded gap, nothing filled in
                m = work / f"gust-{key}.missing.json"
                m.parent.mkdir(parents=True, exist_ok=True)
                m.write_text(json.dumps({"cycle": iso(cycle), "missing": str(e)}))
                r = bucket("cp", str(m), f"s3://{os.environ['R2_BUCKET']}/nbm/done/gust-{key}.json")
                if r.returncode:
                    raise RuntimeError(f"gap marker upload failed: {r.stderr[-300:]}")
                ok.append(f"gust-{key}: NOT ON AWS — recorded as a gap")
                log(f"::warning::gust-{key} not on the bucket: recorded as a gap")
            else:
                waiting.append(f"gust-{key}: not on the bucket yet")
        except Exception as e:
            failures.append(f"gust-{key}: {e}")
            log(f"  ✗ gust-{key}: {e}")
    months_done = []
    if backfill and not dry and not gust_only:
        # One marker per month once every wanted cycle of the whole month is marked (a cycle, or a recorded gap).
        for mo in sorted({f"{c:%Y-%m}" for c in cands}):
            y, m = int(mo[:4]), int(mo[5:])
            last = (datetime(y + (m == 12), m % 12 + 1, 1, tzinfo=timezone.utc) - timedelta(days=1))
            wanted = [c for c in range_cycles(f"{y}{m:02d}01-{last:%Y%m%d}", hrs) if now - c > timedelta(days=3)]
            if month_marker_check(done, wanted):
                mk = work / f"bf-month-{mo}.json"
                mk.write_text(json.dumps({"month": mo, "cycles": len(wanted), "hours": list(hrs),
                                          "gaps": sorted(g for g in gaps if g[4:10] == mo.replace("-", "")),
                                          "parser_version": PARSER_VERSION, "run": gh}))
                r = bucket("cp", str(mk), f"s3://{os.environ['R2_BUCKET']}/nbm/done/bf-month-{mo}.json")
                if r.returncode:
                    raise RuntimeError(f"month marker upload failed: {r.stderr[-300:]}")
                months_done.append(mo)
    report = "\n".join(["NBM:"] + [f"  ✓ {o}" for o in ok] + [f"  … {w}" for w in waiting] + [f"  ✗ {f}" for f in failures]
                       + ([] if ok or waiting or failures else ["  nothing new"]))
    if gust_only:
        report += f"\n  gust backfill: {gust_done} cycles this run{' (dry run)' if dry else ''}, {len(waiting)} left"
        if not dry and not failures and not waiting:
            report += "\nBACKFILL COMPLETE — nothing left in the ranges"
    elif backfill:
        report += (f"\n  backfill: {len(done_rows)} cycles archived ({sum(done_rows.values())} rows), {len(gaps)} gaps, "
                   f"{len(no_snowlvl)} without snow level, months complete this run: {', '.join(months_done) or 'none'}")
        if gaps:
            report += "\n  GAPS (not on NOAA's bucket, left empty): " + ", ".join(gaps)
        if no_snowlvl:
            report += "\n  WARNING no snow level in: " + ", ".join(no_snowlvl)
        if not dry and not failures and not waiting:
            report += "\nBACKFILL COMPLETE — nothing left in the ranges"
    log("\n" + report)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### NBM\n\n```\n{report}\n```\n")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
