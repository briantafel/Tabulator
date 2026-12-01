#!/usr/bin/env python3
"""ECMWF IFS HRES forecast 700 hPa flow at our resort points, labelled `st-1f` (addendum F: docs/storm-type-spec-2026-11-30-addendum-forecast-flow.md,
commit 6b85c0d; parent spec docs/storm-type-spec-2026-11-30.md, commit 6ba9f69). Read-only, public data only (ECMWF open data, expected CC BY 4.0).

    python3 scripts/archive/hres_flow.py pull   <workDir> --winter 2024|2025 [--era5-cells era5_instants.parquet] [--upload] [--smoke N]
    python3 scripts/archive/hres_flow.py labels <workDir> --st1 st-1.parquet --era5-cells era5_instants.parquet [--upload]

pull   For the 00z runs of 25 Oct w .. 29 Apr w+1 (about 187), steps 30, 36 .. 198 h (29), reads the Google Cloud mirror
       https://storage.googleapis.com/ecmwf-open-data/{YYYYMMDD}/00z/ifs/0p25/oper/{YYYYMMDD}000000-{step}h-oper-fc.grib2 by byte range
       (the AWS copy 503-throttles from Actions and is not used): the .index (JSON lines) gives _offset/_length of the four 700 hPa messages
       u, v, t, gh (gh is unused by st-1f; pulled once so a later stage needs no second pass). 8 threads, 5 retries with exponential backoff and
       jitter, eccodes decode on 4 processes. The 12z run of the previous day is fetched (same valid times, step + 12) ONLY for a 00z run with
       a missing step file. Every message is checked (shortName, level 700, isobaricInhPa, dataDate/dataTime = init, step; grid 1440 x 721 from
       90 N; speed 0-120 m/s, T700 -50..30 C, gh700 2000-3600 m); the grid cells must be identical to the ERA5 cells of era5/flow/instants.
       Writes forecast-flow/ifs-hres/instants/winter=YYYY.parquet: issue_date, cycle, init_utc, step_h, valid_utc, resort_id, u700, v700, t700 (C),
       gh700 (m), cell_lat, cell_lon, source, parser_version. LOUD FAILURE (exit 1, nothing uploaded) if more than 0.5 % of the expected
       (run, step, variable) messages are missing after the fallback.
labels Builds forecast-flow/ifs-hres/daily/st-1f.parquet from both winters: one row per resort x local day x lead 1-7, labelled by
       storm_type.label_day() (the st-1 function) on the flow of ONE run chosen by flow_run_for(). Fallbacks (flagged, counted, never newer):
       (a) chosen run has none of the four instants -> the run 12 h older (`run_fallback`); (b) one to three of the four instants missing ->
       the `_12h` label from the 00 and 12 UTC instants of the same run (`label_12h`); (c) otherwise NaN, never imputed.
       thermal_split_c is the ERA5 value of st-1.parquet (addendum C3).
Readings of the addendum chosen before any data (the most conservative where it was ambiguous; written in the report):
  * "run missing" for rule (a) is decided per row: none of the row's four instants (u, v and t all present) exists in the chosen run.
    A run with only some steps absent is a (b) case for the rows that lose an instant. The 12z fallback files are fetched for every step
    absent from a 00z run (covers every row that could need rule (a)).
  * Rule (a) is followed by (b) on the fallback run when it, too, lacks instants (both flags are then set).
  * The grid cell of a resort is the cell stored in era5/flow/instants (checked to be the nearest 0.25 degree cell), not recomputed: a resort
    exactly midway between two cells (arapahoe-basin, lon -105.875) is rounded differently by numpy and xarray, and the smoke run caught it.
  * Rows whose resort time zone makes the rule pick a 12z run (Europe, Japan: no truth in event_model's rows) are NOT labelled
    (status run_not_pulled): the pull fixes 00z runs only.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from multiprocessing import get_context
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "model"))
sys.path.insert(0, str(ROOT / "scripts" / "archive"))
import storm_type as st  # noqa: E402
import era5_flow as ef  # noqa: E402

GCS = "https://storage.googleapis.com/ecmwf-open-data"
SOURCE, PARSER_VERSION = "ecmwf-ifs-oper-gcs", "hres-flow-1"
LABEL_VERSION_F = "st-1f"
STEPS = list(range(30, 199, 6))                  # 29 steps
VARS = ("u", "v", "t", "gh")
MAX_MISSING = 0.005
THREADS, DECODE_PROCS, TRIES = 8, 4, 5
NI, NJ = 1440, 721
INST_KEY = "forecast-flow/ifs-hres/instants/winter={w}.parquet"
DAILY_KEY = "forecast-flow/ifs-hres/daily/st-1f.parquet"


def log(msg: str) -> None:
    print(msg, flush=True)


# ------------------------------------------------------------------------------------------------ the run picker (addendum C1)
def flow_run_for(day_start_utc, lead: int):
    """The ONE HRES run whose flow labels (resort, local day, lead): the newest 00z or 12z run with
    init <= floor6(day_start - 24 * lead h). floor6 then floor12 is floor12. day_start = local midnight of the day in UTC (naive).
    Accepts a Timestamp or a DatetimeIndex (returns the same kind)."""
    if isinstance(day_start_utc, pd.DatetimeIndex):
        return (day_start_utc - pd.Timedelta(hours=24 * lead)).floor("12h")
    return (pd.Timestamp(day_start_utc) - pd.Timedelta(hours=24 * lead)).floor("12h")


def day_starts(dates: pd.DatetimeIndex, tz: str) -> pd.DatetimeIndex:
    """Local midnight of each date, in UTC (naive); the same conversion as storm_type.grid_instants."""
    return dates.tz_localize(tz, ambiguous=True, nonexistent="shift_forward").tz_convert("UTC").tz_localize(None)


def winter_inits(w: int) -> list[pd.Timestamp]:
    """00z runs 25 Oct w .. 29 Apr w+1 (the days a lead 1-7 label of 1 Nov .. 30 Apr can pick for an American time zone)."""
    return list(pd.date_range(f"{w}-10-25", f"{w + 1}-04-29", freq="D"))


# ------------------------------------------------------------------------------------------------ HTTP
class Missing(Exception):
    """The object is not there (HTTP 404): a real answer, not retried."""


STATS = {"requests": 0, "retries": 0, "bytes": 0, "http503": 0}
_lock = threading.Lock()


def http_get(url: str, rng: tuple[int, int] | None = None, tries: int = TRIES, timeout: int = 60) -> bytes:
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "tabulator-hres-flow"})
            if rng:
                req.add_header("Range", f"bytes={rng[0]}-{rng[1]}")
            with _lock:
                STATS["requests"] += 1
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = r.read()
            with _lock:
                STATS["bytes"] += len(data)
            return data
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise Missing(url) from e
            last = e
            with _lock:
                STATS["http503"] += int(e.code == 503)
        except Exception as e:  # noqa: BLE001 - network errors are retried; the last one is raised
            last = e
        with _lock:
            STATS["retries"] += 1
        time.sleep(min(60.0, 2.0 ** i) + random.random())
    raise RuntimeError(f"{url}: {type(last).__name__}: {last}")


def url_base(init: pd.Timestamp, step: int) -> str:
    d, c = init.strftime("%Y%m%d"), init.strftime("%H")
    return f"{GCS}/{d}/{c}z/ifs/0p25/oper/{d}{c}0000-{step}h-oper-fc"


def pick_messages(index_text: str, init: pd.Timestamp, step: int) -> dict[str, tuple[int, int]]:
    """From the JSON-lines .index: {var: (offset, length)} of the 700 hPa u, v, t, gh messages of this file. A message whose index row
    disagrees with the file (date, time, step) is not used."""
    out: dict[str, tuple[int, int]] = {}
    for line in index_text.splitlines():
        if not line.strip():
            continue
        r = json.loads(line)
        if r.get("levtype") != "pl" or str(r.get("levelist")) != "700" or r.get("param") not in VARS:
            continue
        if str(r.get("date")) != init.strftime("%Y%m%d") or int(r.get("time")) != init.hour * 100 or int(r.get("step")) != step:
            continue
        if r["param"] in out:
            raise SystemExit(f"index of {init:%Y-%m-%d %H}z +{step}h lists {r['param']} at 700 hPa twice")
        out[r["param"]] = (int(r["_offset"]), int(r["_length"]))
    return out


def fetch_step(init: pd.Timestamp, step: int) -> dict:
    """-> {"blobs": {var: bytes}, "absent": bool, "errors": [str]}. A variable whose range read fails after the retries is missing."""
    base = url_base(init, step)
    out = {"blobs": {}, "absent": False, "errors": []}
    try:
        idx = http_get(base + ".index").decode()
    except Missing:
        out["absent"] = True
        return out
    except Exception as e:  # noqa: BLE001
        out["absent"] = True
        out["errors"].append(str(e)[:200])
        return out
    sel = pick_messages(idx, init, step)
    for v in VARS:
        if v not in sel:
            continue
        o, n = sel[v]
        try:
            out["blobs"][v] = http_get(base + ".grib2", rng=(o, o + n - 1))
        except Exception as e:  # noqa: BLE001
            out["errors"].append(str(e)[:200])
    return out


# ------------------------------------------------------------------------------------------------ decode (runs in a worker process)
def cell_indices(lats: np.ndarray, lons: np.ndarray, lat0: float, lon0: float, d: float = 0.25) -> tuple[np.ndarray, np.ndarray]:
    """Nearest cell of a grid that starts at (lat0, lon0) and steps d; latitude decreases from lat0 (90 N), longitude increases from lon0."""
    i = np.rint((lat0 - lats) / d).astype(int)
    j = np.rint(((lons - lon0) % 360.0) / d).astype(int) % NI
    return i, j


def decode_messages(job: dict) -> dict:
    """job: {"blobs": {var: bytes}, "init": iso str, "step": int, "lats": [...], "lons": [...]}. -> {var: float array (n_res,), "cell_lat", "cell_lon"}.
    Checks every message's keys and the grid; raises SystemExit-style ValueError on a violation (loud)."""
    import eccodes
    lats, lons = np.asarray(job["lats"], float), np.asarray(job["lons"], float)
    init = pd.Timestamp(job["init"])
    res: dict = {}
    for var, blob in job["blobs"].items():
        gid = eccodes.codes_new_from_message(blob)
        try:
            g = lambda k: eccodes.codes_get(gid, k)  # noqa: E731
            want = {"shortName": var, "level": 700, "typeOfLevel": "isobaricInhPa", "dataDate": int(init.strftime("%Y%m%d")),
                    "dataTime": init.hour * 100, "step": job["step"]}
            for k, w in want.items():
                if g(k) != w:
                    raise ValueError(f"{init:%Y-%m-%d %H}z +{job['step']}h {var}: key {k} is {g(k)!r}, expected {w!r}")
            if g("Ni") != NI or g("Nj") != NJ or g("latitudeOfFirstGridPointInDegrees") != 90.0 or g("iScansNegatively") != 0 or g("jScansPositively") != 0:
                raise ValueError(f"{init:%Y-%m-%d %H}z +{job['step']}h {var}: not a {NI} x {NJ} grid from 90 N, scanned west-east, north-south")
            lon0 = float(g("longitudeOfFirstGridPointInDegrees"))
            vals = eccodes.codes_get_values(gid)
            if vals.size != NI * NJ:
                raise ValueError(f"{var}: {vals.size} values, expected {NI * NJ}")
        finally:
            eccodes.codes_release(gid)
        i, j = cell_indices(lats, lons, 90.0, lon0)
        x = vals.reshape(NJ, NI)[i, j].astype(float)
        if var == "t":
            x = x - 273.15
        res[var] = x
        res["cell_lat"] = 90.0 - 0.25 * i
        res["cell_lon"] = ((lon0 + 0.25 * j + 180.0) % 360.0) - 180.0
    return res


def check_values(res: dict, where: str) -> None:
    """Loud range checks on the decoded point values (addendum 6.1)."""
    if "u" in res and "v" in res:
        s = np.hypot(res["u"], res["v"])
        if not (np.isfinite(s).all() and s.min() >= 0 and s.max() < 120):
            raise SystemExit(f"{where}: 700 hPa wind speed outside 0-120 m/s or not finite ({np.nanmin(s):.1f}..{np.nanmax(s):.1f})")
    if "t" in res and not (np.isfinite(res["t"]).all() and res["t"].min() >= -50 and res["t"].max() <= 30):
        raise SystemExit(f"{where}: T700 outside -50..30 C ({np.nanmin(res['t']):.1f}..{np.nanmax(res['t']):.1f})")
    if "gh" in res and not (np.isfinite(res["gh"]).all() and res["gh"].min() >= 2000 and res["gh"].max() <= 3600):
        raise SystemExit(f"{where}: gh700 outside 2000-3600 m ({np.nanmin(res['gh']):.0f}..{np.nanmax(res['gh']):.0f})")


# ------------------------------------------------------------------------------------------------ the pull
def run_tasks(tasks: list[tuple[pd.Timestamp, int]], lats: np.ndarray, lons: np.ndarray, pool) -> tuple[dict, dict]:
    """Fetch (8 threads) and decode (process pool) every (init, step). -> (data {(init, step): {var: array}}, absent {(init, step): error list})."""
    data, status, cells = {}, {}, {}
    t0, done = time.time(), [0]

    def work(task):
        init, step = task
        f = fetch_step(init, step)
        if f["blobs"]:
            job = {"blobs": f["blobs"], "init": init.isoformat(), "step": step, "lats": lats.tolist(), "lons": lons.tolist()}
            r = pool.submit(decode_messages, job).result()
        else:
            r = {}
        return task, f, r
    with ThreadPoolExecutor(THREADS) as ex:
        futs = [ex.submit(work, t) for t in tasks]
        for fu in as_completed(futs):
            task, f, r = fu.result()                 # a SystemExit / ValueError from a check surfaces here and stops the run
            if r:
                if "cell_lat" in r:
                    cells.setdefault("c", (r["cell_lat"], r["cell_lon"]))
                    if not (np.array_equal(cells["c"][0], r["cell_lat"]) and np.array_equal(cells["c"][1], r["cell_lon"])):
                        raise SystemExit(f"{task[0]:%Y-%m-%d %H}z +{task[1]}h: grid cells differ from the first message")
                check_values({k: v for k, v in r.items() if k in VARS}, f"{task[0]:%Y-%m-%d %H}z +{task[1]}h")
                data[task] = {k: v for k, v in r.items() if k in VARS}
            status[task] = {"absent": f["absent"], "errors": f["errors"]}
            done[0] += 1
            if done[0] % 500 == 0 or done[0] == len(tasks):
                log(f"  {done[0]}/{len(tasks)} step files in {time.time() - t0:.0f} s; requests {STATS['requests']}, retries {STATS['retries']}, "
                    f"503s {STATS['http503']}, {STATS['bytes'] / 1e9:.2f} GB")
    return data, status, cells.get("c")


def read_cell_points(resorts: list[dict], era5_instants: str) -> tuple[np.ndarray, np.ndarray]:
    """The ERA5 cell centre of every resort (era5/flow/instants), checked to be the nearest 0.25 degree cell of the resort point.
    Using the ERA5 cell itself makes 'identical cells' true by construction, including for a resort that sits exactly midway between two
    cells (arapahoe-basin lon -105.875: xarray's tie-break and numpy.rint disagree; the smoke run of 2026-12-01 caught it)."""
    import duckdb
    e = duckdb.connect().execute(f"SELECT DISTINCT resort_id, cell_lat, cell_lon FROM read_parquet('{era5_instants}')").df().set_index("resort_id")
    ids = [r["id"] for r in resorts]
    if set(ids) - set(e.index):
        raise SystemExit(f"ERA5 instants lack resorts {sorted(set(ids) - set(e.index))[:5]}")
    if e.index.duplicated().any():
        raise SystemExit("an ERA5 resort has more than one cell")
    e = e.loc[ids]
    la, lo = e["cell_lat"].to_numpy(float), e["cell_lon"].to_numpy(float)
    dl = np.abs(la - np.array([r["lat"] for r in resorts])); dn = np.abs(((lo - np.array([r["lon"] for r in resorts])) + 180) % 360 - 180)
    if dl.max() > 0.125 + 1e-9 or dn.max() > 0.125 + 1e-9:
        raise SystemExit(f"an ERA5 cell is not the nearest 0.25 degree cell of its resort: {[ids[j] for j in np.where((dl > 0.125 + 1e-9) | (dn > 0.125 + 1e-9))[0]][:5]}")
    return la, lo


def pull_winter(w: int, resorts: list[dict], smoke: int = 0, era5_cells: str | None = None) -> tuple[pd.DataFrame, dict]:
    t_start = time.time()
    if era5_cells:
        lats, lons = read_cell_points(resorts, era5_cells)
    else:
        lats = np.array([r["lat"] for r in resorts]); lons = np.array([r["lon"] for r in resorts])
    inits = winter_inits(w)
    if smoke:
        inits = inits[len(inits) // 2: len(inits) // 2 + smoke]
    expected = len(inits) * len(STEPS) * len(VARS)
    log(f"winter {w}-{(w + 1) % 100:02d}: {len(inits)} 00z runs x {len(STEPS)} steps x {len(VARS)} variables = {expected} messages expected; {len(resorts)} resorts")
    pool = ProcessPoolExecutor(DECODE_PROCS, mp_context=get_context("spawn"))
    try:
        tasks = [(i, s) for i in inits for s in STEPS]
        data, status, cells = run_tasks(tasks, lats, lons, pool)
        missing = {}                                   # (init, step) -> list of missing variables, 00z runs
        for t in tasks:
            have = set(data.get(t, {}))
            if have != set(VARS):
                missing[t] = [v for v in VARS if v not in have]
        runs_with_gap = sorted({i for i, _ in missing})
        log(f"00z pass: {len(missing)} of {len(tasks)} step files lack at least one variable; {len(runs_with_gap)} runs affected; "
            f"{sum(s['absent'] for s in status.values())} step files absent (404 or unreachable)")
        fb_tasks = sorted({(i - pd.Timedelta(hours=12), s + 12) for (i, s) in missing})
        fdata, fstatus, fcells = ({}, {}, None)
        if fb_tasks:
            log(f"12z fallback of the previous day for {len(fb_tasks)} step files (runs {len({i for i, _ in fb_tasks})})")
            fdata, fstatus, fcells = run_tasks(fb_tasks, lats, lons, pool)
    finally:
        pool.shutdown()
    for c in (cells, fcells):
        if c is not None and era5_cells:
            check_cells(c, resorts, era5_cells)
    if cells is None and fcells is None:
        raise SystemExit(f"winter {w}: nothing was decoded")
    cell = cells if cells is not None else fcells
    # missing after the fallback: a 00z message counts as covered when the 12z run of the previous day (step + 12) has it
    miss_after = 0
    for (i, s), vs in missing.items():
        fb = fdata.get((i - pd.Timedelta(hours=12), s + 12), {})
        miss_after += sum(1 for v in vs if v not in fb)
    fb_used = sum(1 for (i, s), vs in missing.items() if any(v in fdata.get((i - pd.Timedelta(hours=12), s + 12), {}) for v in vs))
    pct = miss_after / expected
    errs = [e for st_ in list(status.values()) + list(fstatus.values()) for e in st_["errors"]]
    rep = {"winter": w, "runs_expected": len(inits), "runs_with_any_gap": len(runs_with_gap),
           "runs_fully_missing": sum(1 for i in inits if all((i, s) in missing and len(missing[(i, s)]) == len(VARS) for s in STEPS)),
           "step_files_expected": len(tasks), "step_files_with_gap": len(missing), "fallback_step_files_fetched": len(fb_tasks),
           "fallback_step_files_used": fb_used, "messages_expected": expected,
           "messages_missing_before_fallback": sum(len(v) for v in missing.values()), "messages_missing_after_fallback": miss_after,
           "pct_missing_after_fallback": round(100 * pct, 4), "bytes_downloaded": STATS["bytes"], "requests": STATS["requests"],
           "retries": STATS["retries"], "http503": STATS["http503"], "error_samples": errs[:5], "seconds": round(time.time() - t_start, 1)}
    log("PULL REPORT " + json.dumps(rep))
    if pct > MAX_MISSING:
        raise SystemExit(f"LOUD FAILURE: {pct:.3%} of the expected messages are missing after the fallback (limit {MAX_MISSING:.1%}); nothing uploaded")
    # assemble the long table
    rows = []
    for dd, kind in ((data, 0), (fdata, 12)):
        for (init, step), d in sorted(dd.items()):
            n = len(resorts)
            rows.append(pd.DataFrame({
                "issue_date": init.date(), "cycle": init.hour, "init_utc": init, "step_h": step,
                "valid_utc": init + pd.Timedelta(hours=step), "resort_id": [r["id"] for r in resorts],
                **{f"{k}700": np.round(d[k] if k in d else np.full(n, np.nan), 3) for k in ("u", "v", "t", "gh")},
                "cell_lat": cell[0], "cell_lon": cell[1], "source": SOURCE, "parser_version": PARSER_VERSION}))
    df = pd.concat(rows, ignore_index=True)
    df = df.rename(columns={"u700": "u700", "v700": "v700", "t700": "t700", "gh700": "gh700"})
    df["issue_date"] = pd.to_datetime(df["issue_date"]).dt.date
    return df, rep


def check_cells(cell: tuple, resorts: list[dict], era5_instants: str) -> None:
    """The HRES cell of every resort must be the ERA5 cell of era5/flow/instants (addendum 6.1)."""
    import duckdb
    e = duckdb.connect().execute(f"SELECT DISTINCT resort_id, cell_lat, cell_lon FROM read_parquet('{era5_instants}')").df().set_index("resort_id")
    ids = [r["id"] for r in resorts]
    if set(ids) - set(e.index):
        raise SystemExit(f"ERA5 instants lack resorts {sorted(set(ids) - set(e.index))[:5]}")
    e = e.loc[ids]
    dl = np.abs(e["cell_lat"].to_numpy() - cell[0]); dn = np.abs(((e["cell_lon"].to_numpy() - cell[1]) + 180) % 360 - 180)
    if dl.max() > 1e-6 or dn.max() > 1e-6:
        bad = [ids[j] for j in np.where((dl > 1e-6) | (dn > 1e-6))[0]]
        raise SystemExit(f"HRES cells differ from the ERA5 cells for {len(bad)} resorts: {bad[:5]}")
    log(f"grid cells: identical to the ERA5 cells for all {len(ids)} resorts")


# ------------------------------------------------------------------------------------------------ labels st-1f
def build_arrays(inst: pd.DataFrame, resorts: list[dict]) -> tuple[dict, dict]:
    """-> ({init Timestamp: row index}, {u, v, t, gh: (n_init, 72, n_res)}) from the long instants table."""
    ids = {r["id"]: j for j, r in enumerate(resorts)}
    inits = sorted(pd.to_datetime(inst["init_utc"]).unique())
    pos = {pd.Timestamp(i): k for k, i in enumerate(inits)}
    arr = {k: np.full((len(inits), 72, len(resorts)), np.nan) for k in ("u", "v", "t", "gh")}
    ii = pd.to_datetime(inst["init_utc"]).map(pos).to_numpy()
    ss = (inst["step_h"].to_numpy() // 6).astype(int)
    jj = inst["resort_id"].map(ids).to_numpy()
    if np.isnan(jj.astype(float)).any():
        raise SystemExit("instants hold a resort that is not in resorts.json")
    jj = jj.astype(int)
    for k, c in (("u", "u700"), ("v", "v700"), ("t", "t700"), ("gh", "gh700")):
        arr[k][ii, ss, jj] = inst[c].to_numpy(float)
    return pos, arr


def _gather(arr: dict, pos: dict, init: pd.DatetimeIndex, times: np.ndarray, j: int):
    """(n, 4) u, v, t at the four instants `times` from the run `init` (one per row), NaN where the run, step or value is absent."""
    ii = np.array([pos.get(pd.Timestamp(x), -1) for x in init])
    step = ((times - init.to_numpy().astype("datetime64[ns]")[:, None]) / np.timedelta64(1, "h")).astype(int)
    ok = (ii[:, None] >= 0) & (step >= 0) & (step < 72 * 6) & (step % 6 == 0)
    slot = np.clip(step // 6, 0, 71)
    ic = np.clip(ii, 0, None)[:, None]
    return tuple(np.where(ok, arr[k][ic, slot, j], np.nan) for k in ("u", "v", "t"))


def label_rows(u, v, t, fallback_u=None, fallback_v=None, fallback_t=None, times=None):
    """Applies the addendum fallbacks to the primary (u, v, t) of shape (n, 4) and, when given, the fallback-run arrays. Returns a dict of
    arrays (cls, U, V, S, R, D, speed_bin, t700, n, plus the flags and the _12h label)."""
    hours = pd.DatetimeIndex(times.ravel()).hour.to_numpy().reshape(times.shape)
    use12 = hours % 12 == 0
    pres = lambda a, b, c: np.isfinite(a) & np.isfinite(b) & np.isfinite(c)  # noqa: E731
    p0 = pres(u, v, t)
    fb_row = (p0.sum(1) == 0)
    if fallback_u is not None:
        p1 = pres(fallback_u, fallback_v, fallback_t)
        sel = fb_row & (p1.sum(1) > 0)
        u2 = np.where(sel[:, None], fallback_u, u); v2 = np.where(sel[:, None], fallback_v, v); t2 = np.where(sel[:, None], fallback_t, t)
    else:
        sel = np.zeros(len(u), bool)
        u2, v2, t2 = u, v, t
    p = pres(u2, v2, t2)
    full = p.sum(1) == 4
    # an instant without all of u, v, t counts as missing for the label (it needs the wind; the thermal needs t)
    uu = np.where(p, u2, np.nan); vv = np.where(p, v2, np.nan)
    main = st.label_day(uu, vv)
    h12 = st.label_day(uu, vv, use=use12)

    def mean_if_all(x, use=None):
        use = np.ones(x.shape, bool) if use is None else use
        ok = np.all(np.isfinite(x) | ~use, axis=1)
        return np.where(ok, np.where(use, np.nan_to_num(x), 0.0).sum(1) / use.sum(1), np.nan)
    t_main, t_12 = mean_if_all(np.where(p, t2, np.nan)), mean_if_all(np.where(p, t2, np.nan), use12)
    use_12h = (~full) & (p.sum(1) > 0) & np.isfinite(h12["U"])
    out = {}
    for k in ("U", "V", "S", "R", "D", "cls", "speed_bin"):
        out[k] = np.where(use_12h, h12[k], main[k])
        out[f"{k}_12h"] = h12[k]
    out["n_inst"] = np.where(use_12h, h12["n"], main["n"])
    out["n_inst_12h"] = h12["n"]
    out["t700"] = np.where(use_12h, t_12, t_main)
    out["t700_12h"] = t_12
    out["run_fallback"] = sel
    out["label_12h"] = use_12h
    return out


def build_labels(inst: pd.DataFrame, resorts: list[dict], split: dict, winters=(2024, 2025)) -> pd.DataFrame:
    """st-1f: one row per resort x local day (1 Nov .. 30 Apr) x lead 1-7. Shared by the real build and the tests."""
    pos, arr = build_arrays(inst, resorts)
    frames, grids = [], {}
    for j, r in enumerate(resorts):
        for w in winters:
            key = (r["tz"], w)
            if key not in grids:
                dates, times = st.grid_instants(f"{w}-11-01", f"{w + 1}-04-30", r["tz"])
                grids[key] = (dates, times, day_starts(dates, r["tz"]))
            dates, times, ds = grids[key]
            for lead in range(1, 8):
                init = flow_run_for(ds, lead)
                pulled = (init.hour == 0)                           # only the 00z runs are pulled (as primary)
                u, v, t = _gather(arr, pos, init, times, j)
                init2 = init - pd.Timedelta(hours=12)
                # same valid times from the run 12 h older: step + 12
                u2, v2, t2 = _gather(arr, pos, init2, times, j)
                o = label_rows(u, v, t, u2, v2, t2, times)
                status = np.where(~pulled, "run_not_pulled", np.where(np.isfinite(o["U"]), "ok", "no_label"))
                keep = pulled
                d = pd.DataFrame({
                    "resort_id": r["id"], "region": r["region"], "local_date": dates, "lead": lead, "winter": w,
                    "init_utc": pd.DatetimeIndex(np.where(o["run_fallback"], init2, init)).where(pulled),
                    "run_fallback": o["run_fallback"] & keep, "label_12h": o["label_12h"] & keep, "n_inst": np.where(keep, o["n_inst"], 0),
                    "U": np.where(keep, o["U"], np.nan), "V": np.where(keep, o["V"], np.nan), "S": np.where(keep, o["S"], np.nan),
                    "R": np.where(keep, o["R"], np.nan), "D": np.where(keep, o["D"], np.nan),
                    "cls": np.where(keep, o["cls"], None), "speed_bin": np.where(keep, o["speed_bin"], None),
                    "t700": np.where(keep, o["t700"], np.nan), "status": status})
                for k in ("U", "V", "S", "R", "D", "cls", "speed_bin", "n_inst"):
                    d[f"{k}_12h"] = np.where(keep, o[f"{k}_12h"], np.nan if k not in ("cls", "speed_bin") else None)
                d["t700_12h"] = np.where(keep, o["t700_12h"], np.nan)
                frames.append(d)
    d = pd.concat(frames, ignore_index=True)
    d["thermal_split_c"] = d["resort_id"].map(split)
    if d["thermal_split_c"].isna().any():
        raise SystemExit("a resort has no thermal split in st-1.parquet")
    d["thermal"] = st.thermal_of(d["t700"].to_numpy(), d["thermal_split_c"].to_numpy())
    d["thermal_12h"] = st.thermal_of(d["t700_12h"].to_numpy(), d["thermal_split_c"].to_numpy())
    d["storm_type"] = st.storm_type_of(d["cls"], d["thermal"])
    d["storm_type_12h"] = st.storm_type_of(d["cls_12h"], d["thermal_12h"])
    d["label_version"] = LABEL_VERSION_F
    return d.sort_values(["resort_id", "local_date", "lead"]).reset_index(drop=True)


# ------------------------------------------------------------------------------------------------ output
def sha256_file(p) -> str:
    return st.sha256_of(str(p))


def s3_put(local: Path, key: str) -> None:
    ef.s3_put(local, key)


def cmd_pull(a) -> int:
    resorts = ef.resort_points()
    df, rep = pull_winter(a.winter, resorts, smoke=a.smoke, era5_cells=a.era5_cells)
    out = Path(a.work) / INST_KEY.format(w=a.winter)
    ef.write_parquet(df, out)
    sha = sha256_file(out)
    rep.update({"parquet_rows": len(df), "parquet_bytes": out.stat().st_size, "parquet_sha256": sha, "smoke_runs": a.smoke})
    (Path(a.work) / f"hres-pull-report-{a.winter}.json").write_text(json.dumps(rep, indent=1, default=str) + "\n")
    log(f"wrote {out} ({len(df):,} rows, {out.stat().st_size:,} bytes), sha256 {sha}")
    if a.upload:
        if a.smoke:
            raise SystemExit("--smoke and --upload cannot be combined")
        s3_put(out, INST_KEY.format(w=a.winter))
        log(f"uploaded {INST_KEY.format(w=a.winter)} sha256 {sha}")
    return 0


def cmd_labels(a) -> int:
    import duckdb
    resorts = ef.resort_points()
    parts = []
    for w in (2024, 2025):
        p = Path(a.work) / INST_KEY.format(w=w)
        if not p.exists():
            raise SystemExit(f"{p} missing: pull both winters first")
        parts.append(duckdb.connect().execute(f"SELECT * FROM read_parquet('{p}')").df())
        log(f"read {p}: {len(parts[-1]):,} rows, sha256 {sha256_file(p)}")
    inst = pd.concat(parts, ignore_index=True)
    check_cells((inst.drop_duplicates("resort_id").set_index("resort_id").loc[[r["id"] for r in resorts], "cell_lat"].to_numpy(),
                 inst.drop_duplicates("resort_id").set_index("resort_id").loc[[r["id"] for r in resorts], "cell_lon"].to_numpy()), resorts, a.era5_cells)
    sp = duckdb.connect().execute(f"SELECT resort_id, first(thermal_split_c) AS s, count(DISTINCT thermal_split_c) AS n FROM read_parquet('{a.st1}') GROUP BY 1").df()
    if (sp["n"] != 1).any():
        raise SystemExit("a resort has more than one thermal split in st-1.parquet")
    split = dict(zip(sp["resort_id"], sp["s"]))
    d = build_labels(inst, resorts, split)
    n00 = d[d["status"] != "run_not_pulled"]
    unl = float((n00["status"] == "no_label").mean())
    log(f"st-1f: {len(d):,} resort-day-lead rows; {len(n00):,} on resorts whose rule picks the 00z run; unlabelled among them {unl:.3%}; "
        f"run_fallback {n00['run_fallback'].mean():.3%}; label_12h {n00['label_12h'].mean():.3%}; "
        f"run_not_pulled (12z-run time zones, no truth) {(d['status'] == 'run_not_pulled').sum():,} rows on {d.loc[d['status'] == 'run_not_pulled', 'resort_id'].nunique()} resorts")
    if unl > 0.01:
        raise SystemExit(f"LOUD FAILURE: {unl:.2%} of in-season rows have no st-1f label (limit 1%)")
    if n00["run_fallback"].mean() + n00["label_12h"].mean() > 0.02:
        log("WARNING: fallbacks exceed 2% of rows")
    sb = d["storm_type"].value_counts(normalize=True)
    log("storm type frequency (labelled rows): " + ", ".join(f"{k} {v:.1%}" for k, v in sb.items()))
    for lead in range(1, 8):
        x = d[(d["lead"] == lead) & d["cls"].notna()]
        log(f"  lead {lead}: class frequency " + ", ".join(f"{k} {v:.1%}" for k, v in x["cls"].value_counts(normalize=True).items()))
    out = Path(a.work) / DAILY_KEY
    ef.write_parquet(d.assign(local_date=d["local_date"].dt.date), out)
    sha = sha256_file(out)
    log(f"wrote {out} ({out.stat().st_size:,} bytes), sha256 {sha}")
    if a.upload:
        s3_put(out, DAILY_KEY)
        log(f"uploaded {DAILY_KEY} sha256 {sha}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pull"); p.add_argument("work"); p.add_argument("--winter", type=int, required=True, choices=[2024, 2025])
    p.add_argument("--era5-cells"); p.add_argument("--upload", action="store_true"); p.add_argument("--smoke", type=int, default=0)
    lb = sub.add_parser("labels"); lb.add_argument("work"); lb.add_argument("--st1", required=True)
    lb.add_argument("--era5-cells", required=True); lb.add_argument("--upload", action="store_true")
    a = ap.parse_args()
    return cmd_pull(a) if a.cmd == "pull" else cmd_labels(a)


if __name__ == "__main__":
    sys.exit(main())
