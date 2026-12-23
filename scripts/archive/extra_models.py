#!/usr/bin/env python3
"""More forecast models at our resort points: HRRR precipitation, Canada's HRDPS, NOAA's AIGEFS.

    python3 scripts/archive/extra_models.py <workDir> [--dry-run] [--only MODEL] [--cycle YYYYMMDDHH] [--probe]
                                            [--range YYYYMMDD-YYYYMMDD[,YYYYMMDD-YYYYMMDD…]]

--range (backfill; HRRR only, the one model with history): every cycle in the
inclusive date ranges, newest first, skipping cycles already archived (same
done markers as live). Prints BACKFILL COMPLETE when nothing in the ranges is
left, so the hourly backfill workflow can be switched off.

Added 2026-11-18. Brian compared our model list with OpenSnow's (EPS, ECMWF,
AIFS, HRRR, GFS, AIGEFS, ICON, RDPS, GDPS). Three gaps were worth closing for
accuracy (global ICON was judged low value and left out):

  noaa-hrrr / hrrr     HRRR 3 km surface file (wrfsfc), 00/06/12/18z to 48 h.
                       Until now we archived HRRR's upper air only, not its
                       precipitation. AWS keeps HRRR from 2014: backfillable.
  msc-hrdps / hrdps    Canada's HRDPS 2.5 km (MSC Datamart), 00/06/12/18z to
                       48 h, every resort on its grid (Canada + northern US).
                       The Datamart keeps about a day: collected live only.
  noaa-aigefs / aigefs NOAA's AI GEFS (operational Dec 2025), 0.25°, 31 members
                       (member 0..30), 00z+12z to 240 h, from NOMADS, which
                       keeps ~2 days: collected live only. Precipitation only.
                       Paced to ≤ 80 requests/min (NOMADS blocks heavy users).

Rows match the NBM collector (6 h blocks ending 00/06/12/18 UTC, period_label
null), so the verification table scores them with no special case:
  precip          liquid-equivalent precipitation in the block (mm)
  snow            the model's own snowfall in the block (cm), HRRR only
  temp_min/max    over the block's hourly 2 m temperatures (°C), hourly models
                  only, and only when ≥ 5 of the 6 hours are present
  wind_speed_max  over the block's hourly 10 m winds (km/h), hourly models only
Block precipitation is the difference of the model's run-total accumulation
at the block's end and start. A difference below −0.5 mm fails the run (the
field is not what we think); −0.5…0 is packing noise and stored as 0.

Missing values are never zero: a missing message drops that block, loudly
if a whole lead is missing from a complete cycle.

GUSTS (2026-12-23): "hrrr-gust" and "hrdps-gust" are separate entries with their
own done markers, files (run_id …-<model>-gust-sfc-…) and retries, so a gust
failure never costs or repeats the precip/temp/wind rows. Same source, model,
tier and parser_version as those rows; variable gust_max (km/h) = the highest
hourly gust in the block (HRRR GUST:surface, HRDPS GUST_AGL-10m), ≥ 5 of 6 hours.
It is never filled from wind, nor wind from it. --only hrrr / hrdps includes the
model's gusts; --range does not (HRRR stays on AWS; no gust backfill yet).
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
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from net_retry import Breaker, FetchError, Policy, fetch_bytes  # noqa: E402
from regional_eps import grib_messages  # noqa: E402
from upper_air import (bucket, get_range, grid_from, http, iso, log, merge_ranges,  # noqa: E402
                       nearest, parse_noaa_idx)

ROOT = Path(__file__).resolve().parents[2]
PARSER_VERSION = "extra-models-1"
TIME_LIMIT_S = 50 * 60
BLOCK_H = 6
HRRR_URL = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com"
MSC_ROOTS = ("https://dd.weather.gc.ca/{d}/WXO-DD/model_hrdps/continental/2.5km",
             "https://dd.weather.gc.ca/model_hrdps/continental/2.5km")
# Fallback host for HRDPS ONLY (added 2026-12-18). hpfx is MSC's high-performance mirror of the Datamart. Evidence that it serves
# the same bytes: ONE probe, one cycle (2026-12-18 00z), FOUR files (APCP and TMP at 6 h and 12 h): same sha256 prefix, ETag,
# Last-Modified and Content-Length as dd.weather.gc.ca (run 50296526760). Retention on hpfx is NOT known to equal dd's, so
# keep_days and every deadline in this file still assume dd's ~1 day. Rules: one host per cycle, never mixed; hpfx is used only
# when dd is UNREACHABLE for that cycle (network error, timeout, 5xx), never because dd answered 404 (not published yet:
# hpfx lags dd and the lag can differ); every file's size must equal the size the server stated.
HPFX_ROOT = "https://hpfx.collab.science.gc.ca/{d}/WXO-DD/model_hrdps/continental/2.5km"
NOMADS = "https://nomads.ncep.noaa.gov/pub/data/nccf/com"

MODELS = {
    "hrrr": dict(source="noaa-hrrr", cycles=(0, 6, 12, 18), last=48, ready_h=3, max_km=3.0, keep_days=3, past_cap=2),
    "hrdps": dict(source="msc-hrdps", cycles=(0, 6, 12, 18), last=48, ready_h=5, max_km=3.0, keep_days=1, past_cap=4),
    "aigefs": dict(source="noaa-aigefs", cycles=(0, 12), last=240, ready_h=5, max_km=20.0, keep_days=2,
                   members=31, per_minute=80, past_cap=1),
}
# past_cap: how many cycles PAST the source's retention one live run may try (newest first). They go after every cycle still
# inside retention, so fresh day 1-3 runs are never delayed by history, and a first run that finds days of unmarked old cycles
# (no gap marker existed before 2026-12-18) cannot spend the 50 min re-downloading them (an AIGEFS cycle alone is ~15 min).
# HRDPS gets more: a cycle the Datamart dropped costs one 404.
# A cycle that cannot be collected yet (source unreachable, or not fully published) is retried by every hourly run and
# is NOT a failure while the source still holds it. It becomes one `loud_after_h` hours after the cycle time, i.e. 8 h
# before the source deletes it (keep_days * 24), so there is still time to act. At that point HRDPS archives whatever
# the Datamart has (gaps dropped, never zero) and says so.
GRACE_BEFORE_DELETE_H = 8
LOST_MARGIN_DAYS = 2   # live runs still look at cycles this long PAST the source's retention: a cycle with neither a done marker nor a gap marker is tried again; it is recorded as lost ONLY if the source answers 404 for it (a scheduler that skipped a day cannot make one vanish)
LEAVE_WARN_H = 2       # a cycle within this many hours of leaving the live list with no marker fails the run (never drops out silently)


# Gust entries (2026-12-23). "since": the first cycle they apply to, so switching them on does not report every older cycle
# (which the Datamart has already deleted) as lost.
GUST_SINCE = datetime(2026, 12, 23, 6, tzinfo=timezone.utc)


def _gust_entry(base: str) -> dict:
    return {**MODELS[base], "base": base, "since": GUST_SINCE, "require": "gust_max"}


# Order matters: HRDPS gusts go straight after HRDPS (both are deleted within a day), ahead of the slow AIGEFS.
MODELS = {"hrrr": MODELS["hrrr"], "hrdps": MODELS["hrdps"], "hrdps-gust": _gust_entry("hrdps"),
          "hrrr-gust": _gust_entry("hrrr"), "aigefs": MODELS["aigefs"]}


class NotOnSource(FileNotFoundError):
    """The source answered 404 for the cycle: it is not there (not published yet if young, deleted if past retention).
    Other FileNotFoundErrors mean 'cannot tell' (an HTTP error that is not a 404) and never become a loss record."""


def presence(url: str) -> str:
    """'here', 'absent' (404) or 'unknown' (any other HTTP error: no proof either way). Network errors raise."""
    try:
        http(url, headers={"Range": "bytes=0-0"}, retries=1)
        return "here"
    except urllib.error.HTTPError as e:
        return "absent" if e.code == 404 else "unknown"


def require_cycle(url: str, what: str) -> None:
    p = presence(url)
    if p == "absent":
        raise NotOnSource(f"{what} (404)")
    if p == "unknown":
        raise FileNotFoundError(f"{what} (the source answered an HTTP error that is not a 404: not proof it is gone)")
HRDPS_POLICY = Policy(timeout=30, tries=4, base=2, cap=30, max_total=150)  # one file: at most ~2.5 min, never 7 x 90 s
HRDPS_BREAKER = 6   # files that exhausted retries in one cycle before the rest are not tried (a stalled server costs minutes)
NET_STATS: dict = {}   # retries / recovered / gave_up counters for the run summary
SERVED: dict = {}      # {"host": ...} of the HRDPS cycle last collected
GAPS: list[str] = []   # files a salvaged HRDPS cycle did not have


def loud_after_h(cfg) -> float:
    return cfg["keep_days"] * 24 - GRACE_BEFORE_DELETE_H


PLAUSIBLE = {"precip": (0, 300), "snow": (0, 400), "temp_min": (-60, 45), "temp_max": (-60, 45),
             "wind_speed_max": (0, 400), "gust_max": (0, 500)}


# ---------------------------------------------------------------- blocks
def build_blocks(cycle: datetime, acc: dict[int, dict[str, np.ndarray]], inst: dict[int, dict[str, np.ndarray]],
                 last: int) -> list[tuple[datetime, datetime, str, str, np.ndarray]]:
    """(start, end, variable, unit, values) per 6 h block.

    acc: lead → {"precip" mm, "snow" cm} accumulated since the run started
         (lead 0 is zero by definition).
    inst: lead → {"t" °C, "wind" km/h} instants (hourly models)."""
    out = []
    for end_lead in range(BLOCK_H, last + 1, BLOCK_H):
        start_lead = end_lead - BLOCK_H
        a1 = acc.get(end_lead)
        a0 = acc.get(start_lead) if start_lead else {k: 0.0 for k in (a1 or {})}
        if not a1 or a0 is None:
            continue
        start, end = cycle + timedelta(hours=start_lead), cycle + timedelta(hours=end_lead)
        for var, unit in (("precip", "mm"), ("snow", "cm")):
            if var in a1 and var in a0:
                d = np.asarray(a1[var], dtype=float) - np.asarray(a0[var], dtype=float)
                fin = d[np.isfinite(d)]
                if fin.size and fin.min() < -0.5:
                    raise RuntimeError(f"{var} block {start_lead}–{end_lead} h goes negative ({fin.min():.2f}) — "
                                       "the field is not a run-total accumulation")
                out.append((start, end, var, unit, np.where(d < 0, 0.0, d)))
        hours = [inst[l] for l in range(start_lead + 1, end_lead + 1) if l in inst]
        t = [h["t"] for h in hours if "t" in h]
        if len(t) >= 5:
            out.append((start, end, "temp_min", "C", np.nanmin(t, axis=0)))
            out.append((start, end, "temp_max", "C", np.nanmax(t, axis=0)))
        w = [h["wind"] for h in hours if "wind" in h]
        if len(w) >= 5:
            out.append((start, end, "wind_speed_max", "km/h", np.nanmax(w, axis=0)))
    return out


def build_gust_blocks(cycle: datetime, inst: dict[int, dict[str, np.ndarray]], last: int):
    """gust_max per 6 h block: the highest hourly gust (already km/h). A resort needs ≥ 5 of the 6 hours, else no value."""
    out = []
    for end_lead in range(BLOCK_H, last + 1, BLOCK_H):
        g = [inst[l]["gust"] for l in range(end_lead - BLOCK_H + 1, end_lead + 1) if "gust" in inst.get(l, {})]
        if len(g) < 5:
            continue
        a = np.asarray(g, dtype=float)
        enough = np.isfinite(a).sum(axis=0) >= 5
        top = np.where(enough, np.max(np.where(np.isfinite(a), a, -np.inf), axis=0), np.nan)
        out.append((cycle + timedelta(hours=end_lead - BLOCK_H), cycle + timedelta(hours=end_lead), "gust_max", "km/h", top))
    return out


# ---------------------------------------------------------------- HRRR (wrfsfc)
def hrrr_picks(idx: list[dict], lead: int) -> list[tuple[dict, str, str, object]]:
    inst_fc = {"anl", "0 hour fcst"} if lead == 0 else {f"{lead} hour fcst"}
    # wgrib2 writes whole-day accumulations in days: f24 → "0-1 day acc fcst" (live run 2026-11-18).
    acc_fc = {f"0-{lead} hour acc fcst"} | ({f"0-{lead // 24} day acc fcst"} if lead % 24 == 0 else set())
    out = []
    for e in idx:
        key = (e["var"], e["level"])
        if e["fcst"] in inst_fc and key == ("TMP", "2 m above ground"):
            out.append((e, "t", "C", lambda a: a - 273.15))
        elif e["fcst"] in inst_fc and key in (("UGRD", "10 m above ground"), ("VGRD", "10 m above ground")):
            out.append((e, e["var"][0].lower(), "m/s", lambda a: a))
        elif lead % BLOCK_H == 0 and e["fcst"] in acc_fc and key == ("APCP", "surface"):
            out.append((e, "precip", "mm", lambda a: a))
        elif lead % BLOCK_H == 0 and e["fcst"] in acc_fc and key == ("ASNOW", "surface"):
            out.append((e, "snow", "cm", lambda a: a * 100.0))  # m → cm
    return out


def collect_hrrr(cfg, cycle, resorts, deadline):
    leads = list(range(1, cfg["last"] + 1))
    url = lambda l: f"{HRRR_URL}/hrrr.{cycle:%Y%m%d}/conus/hrrr.t{cycle:%H}z.wrfsfcf{l:02d}.grib2"
    require_cycle(url(cfg["last"]) + ".idx", "cycle not complete on the bucket yet")

    def index(l):
        try:
            return l, hrrr_picks(parse_noaa_idx(http(url(l) + ".idx").decode()), l)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return l, None
            raise

    with ThreadPoolExecutor(max_workers=16) as pool:
        picks = dict(pool.map(index, leads))
    # NOAA's archive occasionally lacks one hour of a run (2026-01-14 18z: one file 404).
    # Drop that hour: blocks that need it are skipped (never zero), the rest are kept.
    gone = sorted(l for l, p in picks.items() if p is None)
    if gone:
        if len(gone) > 6:
            raise RuntimeError(f"{len(gone)} of {len(leads)} hourly files missing (first f{gone[0]:02d})")
        log(f"    GAP: hourly files missing on AWS: {', '.join(f'f{l:02d}' for l in gone)} — affected blocks dropped")
        picks = {l: p for l, p in picks.items() if p is not None}
    if 1 not in picks:
        raise RuntimeError("f01 missing — no grid to read")
    for l, p in picks.items():
        need = {"t", "u", "v"} | ({"precip"} if l % BLOCK_H == 0 else set())
        have = {v for _, v, _, _ in p}
        if not need <= have:
            raise RuntimeError(f"f{l:02d}: missing {sorted(need - have)} in the .idx — the inventory format may have changed")
    e0 = picks[1][0][0]
    lat, lon = grid_from(get_range(url(1), e0["start"], e0["end"]))
    ids, pts, vals = fetch_points(cfg, resorts, lat, lon,
                                  [(l, url(l), g) for l, p in picks.items() for g in merge_ranges(p)], deadline)
    return ids, pts, {None: vals}


def hrrr_gust_picks(idx: list[dict], lead: int) -> list[tuple[dict, str, str, object]]:
    return [(e, "gust", "km/h", lambda a: a * 3.6) for e in idx
            if (e["var"], e["level"], e["fcst"]) == ("GUST", "surface", f"{lead} hour fcst")]


def collect_hrrr_gust(cfg, cycle, resorts, deadline):
    leads = list(range(1, cfg["last"] + 1))
    url = lambda l: f"{HRRR_URL}/hrrr.{cycle:%Y%m%d}/conus/hrrr.t{cycle:%H}z.wrfsfcf{l:02d}.grib2"
    require_cycle(url(cfg["last"]) + ".idx", "cycle not complete on the bucket yet")

    def index(l):
        try:
            return l, hrrr_gust_picks(parse_noaa_idx(http(url(l) + ".idx").decode()), l)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return l, None
            raise

    with ThreadPoolExecutor(max_workers=16) as pool:
        picks = dict(pool.map(index, leads))
    gone = sorted(l for l, p in picks.items() if p is None)
    if len(gone) > 6:
        raise RuntimeError(f"{len(gone)} of {len(leads)} hourly files missing (first f{gone[0]:02d})")
    if gone:
        log(f"    GAP: hourly files missing on AWS: {', '.join(f'f{l:02d}' for l in gone)} — affected gust blocks dropped")
    picks = {l: p for l, p in picks.items() if p is not None}
    bad = sorted(l for l, p in picks.items() if len(p) != 1)
    if bad or not picks:
        raise RuntimeError(f"expected one GUST:surface line per lead; wrong at {', '.join(f'f{l:02d}' for l in bad[:8]) or 'every lead'} "
                           "— the inventory format may have changed")
    first = min(picks)
    e0 = picks[first][0][0]
    lat, lon = grid_from(get_range(url(first), e0["start"], e0["end"]))
    ids, pts, vals = fetch_points(cfg, resorts, lat, lon,
                                  [(l, url(l), g) for l, p in picks.items() for g in merge_ranges(p)], deadline)
    return ids, pts, {None: vals}


def fetch_points(cfg, resorts, lat, lon, jobs, deadline, workers=16):
    """Byte-range jobs → (ids, pts, {lead: {name: values at resorts}})."""
    pts = nearest(lat, lon, resorts, cfg["max_km"])
    if not pts:
        raise RuntimeError("no resort inside the model grid")
    ids = list(pts)
    cells = np.array([pts[i][0] for i in ids])

    def fetch(job):
        lead, u, group = job
        if time.time() > deadline:
            raise TimeoutError("time limit")
        raw = get_range(u, group[0][0]["start"], group[-1][0]["end"])
        msgs = [np.asarray(v, dtype=float)[cells] for _, v in grib_messages(raw)]
        if len(msgs) != len(group):
            raise RuntimeError(f"{u.rsplit('/', 1)[-1]}: {len(msgs)} GRIB messages for {len(group)} index entries")
        return lead, group, msgs, len(raw)

    vals: dict[int, dict[str, np.ndarray]] = {}
    nbytes, t0 = 0, time.time()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for lead, group, msgs, n in pool.map(fetch, jobs):
            nbytes += n
            for (_, name, _, tf), arr in zip(group, msgs):
                if name is None:
                    continue
                arr = np.where(np.abs(arr) > 1e19, np.nan, arr)
                vals.setdefault(lead, {})[name] = tf(arr)
    log(f"    {len(ids)} resorts on the grid; fetched {nbytes / 1e6:.0f} MB in {time.time() - t0:.0f} s")
    return ids, pts, vals


def split(vals: dict[int, dict[str, np.ndarray]]):
    """Per-lead fields → (accumulations, instants with wind speed in km/h)."""
    acc, inst = {}, {}
    for l, f in vals.items():
        a = {k: f[k] for k in ("precip", "snow") if k in f}
        if a:
            acc[l] = a
        i = {}
        if "t" in f:
            i["t"] = f["t"]
        if "u" in f and "v" in f:
            i["wind"] = np.hypot(f["u"], f["v"]) * 3.6
        elif "wind" in f:
            i["wind"] = f["wind"] * 3.6
        if i:
            inst[l] = i
    return acc, inst


# ---------------------------------------------------------------- HRDPS (MSC Datamart)
HRDPS_FILES = (("TMP", "AGL-2m", "t", lambda a: a - 273.15), ("WIND", "AGL-10m", "wind", lambda a: a),
               ("APCP", "Sfc", "precip", lambda a: a))
# The central estimate, m/s. The Datamart also has GUST-Min / GUST-Max (and a WEonG GUST); not collected.
HRDPS_GUST_FILES = (("GUST", "AGL-10m", "gust", lambda a: a * 3.6),)


def hrdps_url(root: str, cycle: datetime, lead: int, var: str, level: str) -> str:
    base = root.format(d=f"{cycle:%Y%m%d}")
    return (f"{base}/{cycle:%H}/{lead:03d}/{cycle:%Y%m%dT%HZ}_MSC_HRDPS_{var}_{level}_RLatLon0.0225_PT{lead:03d}H.grib2")


def hrdps_get(url: str, breaker: Breaker, headers: dict | None = None, meta: dict | None = None, head_only: bool = False) -> bytes:
    return fetch_bytes(url, headers, HRDPS_POLICY, breaker, stats=NET_STATS, meta=meta, head_only=head_only)


def hrdps_exists(url: str, breaker: Breaker, sizes: dict | None = None) -> bool:
    """True if the file is there, False on 404. Network trouble and 5xx raise FetchError (transient): an unreachable
    Datamart is never read as 'cycle not published'. If `sizes` is given, the file's total size (from Content-Range) is
    recorded there so the download can be checked against it."""
    meta: dict = {}
    try:
        hrdps_get(url, breaker, {"Range": "bytes=0-0"}, meta=meta, head_only=True)
    except FetchError as e:
        if e.kind == "404":
            return False
        raise
    m = re.search(r"/(\d+)\s*$", meta.get("content_range") or "")
    if sizes is not None:
        if m:
            sizes[url] = int(m.group(1))                       # 206 Content-Range: the file's total size
        elif meta.get("status") == 200 and str(meta.get("content_length") or "").isdigit():
            sizes[url] = int(meta["content_length"])           # Range ignored: a 200's Content-Length IS the total (body not read)
            NET_STATS["range_ignored"] = NET_STATS.get("range_ignored", 0) + 1
        else:
            NET_STATS["unverified"] = NET_STATS.get("unverified", 0) + 1   # the server stated no size: this file cannot be size-checked
    return True


def hrdps_checked(url: str, breaker: Breaker, sizes: dict) -> bytes:
    """Download, and refuse bytes whose length differs from the size the server stated for that file."""
    raw = hrdps_get(url, breaker)
    want = sizes.get(url)
    if want is not None and len(raw) != want:
        breaker.record()
        raise FetchError(url, "size-mismatch", f"received {len(raw)} bytes, the server states {want}")
    return raw


def hrdps_pick_root(cycle: datetime, cfg, salvage: bool):
    """The one host+path this cycle is read from: (root, breaker). dd.weather.gc.ca first. Only if dd is UNREACHABLE
    (transient FetchError) is hpfx tried; dd answering 404 means 'not published yet' and is never a reason to switch."""
    last_probe, first_probe = (("APCP", "Sfc"), ("TMP", "AGL-2m")) if "base" not in cfg else (("GUST", "AGL-10m"),) * 2
    probes = [(cfg["last"], *last_probe)] + ([(1, *first_probe)] if salvage else [])
    down = None
    breaker = Breaker(HRDPS_BREAKER)
    for lead, var, level in probes:
        for r in MSC_ROOTS:
            try:
                if hrdps_exists(hrdps_url(r, cycle, lead, var, level), breaker):
                    return r, breaker
            except FetchError as e:
                if not e.transient:
                    raise
                down = e
                break
        if down:
            break
    if down is None:
        return None, breaker
    fb = Breaker(HRDPS_BREAKER)
    try:
        for lead, var, level in probes:
            if hrdps_exists(hrdps_url(HPFX_ROOT, cycle, lead, var, level), fb):
                log(f"    dd.weather.gc.ca unreachable ({down.kind}); this whole cycle is read from hpfx.collab.science.gc.ca")
                return HPFX_ROOT, fb
    except FetchError as e:
        raise FetchError(down.url, down.kind, f"{down.detail}; fallback hpfx also failed ({e.kind}: {e.detail})", status=down.status, attempts=down.attempts)
    raise FetchError(down.url, down.kind, f"{down.detail}; hpfx answered but does not (yet) have the cycle's last file", status=down.status, attempts=down.attempts)


def collect_hrdps(cfg, cycle, resorts, deadline):
    """cfg["salvage"] (set by main once the cycle is within GRACE_BEFORE_DELETE_H of deletion) archives what the Datamart
    has instead of waiting for all of it; the files it lacks are listed in GAPS. SERVED["host"] says which host served it."""
    salvage = bool(cfg.get("salvage"))
    GAPS.clear()
    SERVED.clear()
    root, breaker = hrdps_pick_root(cycle, cfg, salvage)
    if root is None:   # every probe answered 404 (an unreachable host raises FetchError instead)
        raise NotOnSource("cycle not complete on the Datamart (or older than its ~1 day)")
    SERVED["host"] = re.match(r"https://([^/]+)", root).group(1)
    jobs = []
    for l in range(1, cfg["last"] + 1):
        for var, level, name, tf in cfg.get("files", HRDPS_FILES):
            if name == "precip" and l % BLOCK_H:
                continue
            jobs.append((l, hrdps_url(root, cycle, l, var, level), name, tf))
    # Ask for 1 byte of every file first (cheap): it gives each file's stated size for the download check, and a cycle with a
    # hole is not downloaded (~300 MB) every hour until it is complete or salvage time.
    sizes: dict = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        flags = list(pool.map(lambda j: hrdps_exists(j[1], breaker, sizes), jobs))
    absent = [j for j, here in zip(jobs, flags) if not here]
    SERVED["unverified"] = sum(1 for j, here in zip(jobs, flags) if here and j[1] not in sizes)
    if absent:
        names = [f"{j[2]}@{j[0]}h" for j in absent]
        if not salvage:
            raise FileNotFoundError(f"{len(absent)} files missing from the cycle on the Datamart (first: {names[0]}); nothing downloaded")
        GAPS.extend(names)
        jobs = [j for j, here in zip(jobs, flags) if here]
        log(f"    GAP: {len(names)} files missing, salvaging the rest: {', '.join(names[:12])}")
    grid = None
    for job in jobs[:6]:   # the first file that exists gives the grid (a 404 on one is a gap, not a reason to stop)
        try:
            grid = grid_from(hrdps_checked(job[1], breaker, sizes))
            break
        except FetchError as e:
            if e.kind != "404":
                raise
    if grid is None:
        raise NotOnSource("none of the first HRDPS files exist (404): no grid to read")
    lat, lon = grid
    pts = nearest(lat, lon, resorts, cfg["max_km"])
    if not pts:
        raise RuntimeError("no resort inside the HRDPS grid")
    ids = list(pts)
    cells = np.array([pts[i][0] for i in ids])
    del lat, lon

    def fetch(job):
        l, u, name, tf = job
        if time.time() > deadline:
            raise TimeoutError("time limit")
        try:
            raw = hrdps_checked(u, breaker, sizes)
        except FetchError as e:
            if e.kind == "404":
                return l, name, None, 0
            raise
        msgs = [np.asarray(v, dtype=float)[cells] for _, v in grib_messages(raw)]
        if len(msgs) != 1:
            raise RuntimeError(f"{u.rsplit('/', 1)[-1]}: {len(msgs)} GRIB messages, expected 1")
        arr = np.where(np.abs(msgs[0]) > 1e19, np.nan, msgs[0])
        return l, name, tf(arr), len(raw)

    vals: dict[int, dict[str, np.ndarray]] = {}
    missing, nbytes, t0 = [], 0, time.time()
    pool = ThreadPoolExecutor(max_workers=8)  # MSC asks for moderate load
    try:
        for l, name, arr, n in pool.map(fetch, jobs):
            nbytes += n
            if arr is None:
                missing.append(f"{name}@{l}h")
            else:
                vals.setdefault(l, {})[name] = arr
    finally:
        pool.shutdown(wait=True, cancel_futures=True)   # a raised error does not leave 1000 queued downloads running
    log(f"    {len(ids)} resorts on the grid ({'dated' if '{d}' in root else 'legacy'} Datamart path); "
        f"fetched {nbytes / 1e6:.0f} MB in {time.time() - t0:.0f} s")
    if missing:
        if not salvage:
            # Not archived: a partial cycle would get a done marker and never be completed. Retried every hour.
            raise FileNotFoundError(f"{len(missing)} files missing from the cycle on the Datamart (first: {missing[0]})")
        GAPS.extend(missing)
        log(f"    GAP: {len(missing)} files missing, salvaging the rest: {', '.join(missing[:12])}")
    return ids, pts, {None: vals}


# ---------------------------------------------------------------- AIGEFS (NOMADS)
def probe_aigefs() -> None:
    """Print AIGEFS's layout on NOMADS (first probe 2026-11-18: aigefs.YYYYMMDD/HH/
    mem000…mem030 + ensstat/), so the collector can be written against it."""
    now = datetime.now(timezone.utc)
    links = lambda text: [x for x in re.findall(r"href=[\"']?([^\"' >]+)", text, flags=re.I) if not x.startswith(("?", "/", "http"))]
    day = sorted(x for x in links(http(f"{NOMADS}/aigefs/prod/", retries=1).decode()) if x.startswith("aigefs."))[-1]
    hours = sorted(links(http(f"{NOMADS}/aigefs/prod/{day}", retries=1).decode()))
    log(f"{day}: {hours}")
    for hh in hours[:1]:
        for mem in ("mem001/",):
            path = f"{NOMADS}/aigefs/prod/{day}{hh}{mem}"
            for _ in range(6):
                text = http(path, retries=1).decode(errors="replace")
                ls = links(text)
                files = [x for x in ls if not x.endswith("/")]
                log(f"  {path}: {len(ls)} links")
                if not ls:
                    log("  raw listing:\n" + text[:1500])
                    break
                if files:
                    kinds = sorted({re.sub(r"\.f\d{3}", ".fFFF", f) for f in files})
                    log(f"  {len(files)} files, kinds: {kinds}")
                    for idx in [f for f in files if f.endswith(".f024.grib2.idx")][:3]:
                        lines = http(path + idx, retries=1).decode(errors="replace").splitlines()
                        log(f"  {idx}: {len(lines)} lines\n    " + "\n    ".join(l for l in lines if not re.search(r":(\d+) mb:", l) or re.search(r":(1000|850|700|500) mb:", l)))
                    break
                path += ls[0]
    log(f"probe done {iso(now)}")


AIGEFS_ROOT = f"{NOMADS}/aigefs/prod"


def aigefs_url(cycle: datetime, member: int, lead: int) -> str:
    return (f"{AIGEFS_ROOT}/aigefs.{cycle:%Y%m%d}/{cycle:%H}/mem{member:03d}/model/atmos/grib2/"
            f"aigefs.t{cycle:%H}z.sfc.f{lead:03d}.grib2")


AIGEFS_SHORT = {"tp": "precip6", "10u": "u", "10v": "v", "2t": "t"}  # eccodes short names (PRMSL ignored)


def aigefs_fields(raw: bytes, lead: int) -> dict[str, np.ndarray]:
    """The 5-message sfc file (probe 2026-11-18): UGRD/VGRD 10 m, TMP 2 m, PRMSL,
    APCP as the 6 h accumulation ending at the lead. Matched by eccodes short name."""
    out, seen = {}, []
    for keys, values in grib_messages(raw):
        seen.append(keys.get("shortName"))
        name = AIGEFS_SHORT.get(keys.get("shortName"))
        if name:
            out[name] = np.asarray(values, dtype=float)
    if "precip6" not in out:
        raise RuntimeError(f"f{lead:03d}: no precipitation message (short names seen: {seen})")
    return out


def collect_aigefs(cfg, cycle, resorts, deadline):
    """31 members × 6-hourly sfc files, whole file each (~4 MB, 5 messages), paced
    under NOMADS's request limit. Precipitation only (one instant per 6 h block
    is too few for a low/high or a peak wind)."""
    leads = list(range(BLOCK_H, cfg["last"] + 1, BLOCK_H))
    members = range(cfg["members"])
    require_cycle(aigefs_url(cycle, cfg["members"] - 1, cfg["last"]), "cycle not complete on NOMADS yet (or older than its ~2 days)")
    first = http(aigefs_url(cycle, 0, BLOCK_H))
    lat, lon = grid_from(first)
    pts = nearest(lat, lon, resorts, cfg["max_km"])
    ids = list(pts)
    cells = np.array([pts[i][0] for i in ids])
    del lat, lon
    gap = 60.0 / cfg["per_minute"]
    workers = 4
    jobs = [(m, l) for m in members for l in leads]

    def fetch(job):
        m, l = job
        t = time.time()
        if t > deadline:
            raise TimeoutError("time limit")
        raw = first if (m, l) == (0, BLOCK_H) else http(aigefs_url(cycle, m, l))
        f = aigefs_fields(raw, l)
        time.sleep(max(0.0, gap * workers - (time.time() - t)))  # pace: ≤ per_minute requests overall
        return m, l, {k: np.where(np.abs(v[cells]) > 1e19, np.nan, v[cells]) for k, v in f.items()}, len(raw)

    by_member: dict[int, dict[int, dict[str, np.ndarray]]] = {}
    nbytes, t0 = 0, time.time()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for m, l, f, n in pool.map(fetch, jobs):
            nbytes += n
            by_member.setdefault(m, {})[l] = f
    log(f"    {len(ids)} resorts; {len(jobs)} files, {nbytes / 1e6:.0f} MB in {time.time() - t0:.0f} s")
    out = {}
    for m, per_lead in by_member.items():
        total, vals = np.zeros(len(ids)), {}
        for l in leads:  # 6 h amounts → run totals, so build_blocks treats every model alike
            total = total + per_lead[l]["precip6"]
            vals[l] = {"precip": total.copy()}
        out[m] = vals
    return ids, pts, out


MODELS["hrdps-gust"]["files"] = HRDPS_GUST_FILES
COLLECT = {"hrrr": collect_hrrr, "hrdps": collect_hrdps, "aigefs": collect_aigefs,
           "hrdps-gust": collect_hrdps, "hrrr-gust": collect_hrrr_gust}


def probe_gmax() -> None:
    """TEMPORARY: which time window HRDPS GUST-Max covers."""
    import eccodes, tempfile
    day = f"{datetime.now(timezone.utc) - timedelta(hours=12):%Y%m%d}"
    c = datetime.strptime(day + "00", "%Y%m%d%H").replace(tzinfo=timezone.utc)

    def get(var, lead, show=False):
        raw = hrdps_get(hrdps_url(MSC_ROOTS[0], c, lead, var, "AGL-10m"), Breaker(9))
        with tempfile.NamedTemporaryFile() as f:
            f.write(raw); f.flush()
            with open(f.name, "rb") as fh:
                g = eccodes.codes_grib_new_from_file(fh)
                if show:
                    out = {}
                    for k in ("productDefinitionTemplateNumber", "stepType", "forecastTime", "startStep", "endStep", "stepRange",
                              "indicatorOfUnitOfTimeRange", "typeOfStatisticalProcessing", "typeOfTimeIncrement",
                              "indicatorOfUnitForTimeRange", "lengthOfTimeRange", "indicatorOfUnitForTimeIncrement", "timeIncrement",
                              "dataDate", "dataTime", "validityDate", "validityTime", "hourOfEndOfOverallTimeInterval"):
                        try:
                            out[k] = eccodes.codes_get(g, k)
                        except Exception:
                            out[k] = "absent"
                    log(f"{var} f{lead:03d}: {out}")
                v = np.asarray(eccodes.codes_get_values(g))
                eccodes.codes_release(g)
        return v

    mx, ins = {}, {}
    for l in range(1, 9):
        mx[l] = get("GUST-Max", l, show=True)
    for l in range(0, 9):
        try:
            ins[l] = get("GUST", l, show=l in (1, 6))
        except Exception as e:
            log(f"GUST f{l:03d}: {e}")
    get("GUST-Max", 48, show=True)
    for l in range(2, 9):
        log(f"f{l}: GUSTMax(l)>=GUSTMax(l-1) at {np.mean(mx[l] >= mx[l-1] - 0.01):.3f} of cells; "
            f">=GUST(l) {np.mean(mx[l] >= ins[l] - 0.05):.3f}; >=GUST(l-1) {np.mean(mx[l] >= ins[l-1] - 0.05):.3f}; "
            f">=GUST(l-2) {np.mean(mx[l] >= ins.get(l-2, ins[l-1]) - 0.05):.3f}; mean max {mx[l].mean():.2f} inst {ins[l].mean():.2f}")


# ---------------------------------------------------------------- rows
def to_rows(model, cfg, cycle, ids, pts, members, fetched_at, run_id):
    """members: {member (None for deterministic): {lead: fields}}."""
    blocks = []
    for member, vals in members.items():
        if cfg.get("require") == "gust_max":
            built = build_gust_blocks(cycle, vals, cfg["last"])
        else:
            acc, inst = split(vals)
            built = build_blocks(cycle, acc, inst, cfg["last"])
        blocks += [(member, *b) for b in built]
    model = cfg.get("base", model)   # gust rows carry the same model name as the model's other rows
    rows, bad = [], []
    for member, start, end, var, unit, arr in blocks:
        fin = arr[np.isfinite(arr)]
        lo, hi = PLAUSIBLE[var]
        if fin.size and (fin.min() < lo or fin.max() > hi):
            bad.append(f"{var} outside {(lo, hi)} (min {fin.min():.2f}, max {fin.max():.2f})")
        for k, rid in enumerate(ids):
            v = float(arr[k])
            if not math.isfinite(v):
                continue
            rows.append({
                "source": cfg["source"], "kind": "forecast", "resort_id": rid, "tier": "mid", "elevation_m": None,
                "lat": round(pts[rid][1], 4), "lon": round(pts[rid][2], 4), "station_id": None,
                "issued_at": iso(cycle), "fetched_at": fetched_at, "valid_start": iso(start), "valid_end": iso(end),
                "period_label": None, "variable": var, "value": round(v, 2), "value_text": None, "unit": unit,
                "model": model, "member": member, "run_id": run_id, "parser_version": PARSER_VERSION,
            })
    if bad:
        raise RuntimeError("implausible values — not archived: " + "; ".join(sorted(set(bad))))
    have = {r["variable"] for r in rows}
    need = cfg.get("require", "precip")
    if need not in have:
        raise RuntimeError("no precipitation blocks built" if need == "precip" else f"no {need} blocks built")
    for var in sorted(have):
        v = [r["value"] for r in rows if r["variable"] == var]
        log(f"    {var}: {len(v)} rows, min {min(v):.2f} max {max(v):.2f} mean {sum(v) / len(v):.2f}")
    return rows


def unresolved(model, cfg, key, cycle, age_h, live, loud, reason, failures, waiting, work, dry, outcome="error"):
    """A cycle that could not be collected this run. Never silent once it matters, and never recorded as lost unless the
    source said so. `outcome`: "absent" = we asked and the source answered 404; "error" = we asked and something else went
    wrong (unreachable, 4xx, a parser error); "skipped" = not asked this run (time limit, per-run cap of past cycles).
      not live (--cycle/--range)  a wait
      live, absent from 1 h before retention ends   LOST: a failure AND a gap marker in R2 (recorded once)
      live, within LEAVE_WARN_H of leaving the list a failure: it leaves unrecorded, someone has to look (no marker:
                                  the source never confirmed the loss, and for HRRR AWS keeps everything)
      live, error past retention  a failure every run, no marker (the next run asks again)
      live, skipped past retention a wait (warning): not asked is not lost
      live, loud (8 h to deletion) a failure every run
      live, young                 a wait, retried every hour"""
    keep_h = cfg["keep_days"] * 24
    window_h = (cfg["keep_days"] + LOST_MARGIN_DAYS) * 24
    left = max(0.0, keep_h - age_h)
    if not live:
        waiting.append(f"{key}: {reason}")
    elif outcome == "absent" and age_h >= keep_h - 1:
        failures.append(f"{key}: LOST: {reason} — {age_h:.0f} h old, {cfg['source']} keeps ~{keep_h} h and answered 404; recorded as a gap, nothing archived (never zero)")
        if not dry:
            m = work / f"{key}.missing.json"
            m.parent.mkdir(parents=True, exist_ok=True)
            m.write_text(json.dumps({"cycle": iso(cycle), "missing": reason}))
            r = bucket("cp", str(m), f"s3://{os.environ['R2_BUCKET']}/extra-models/done/{key}.json")
            if r.returncode:
                raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")
    elif age_h >= window_h - LEAVE_WARN_H:
        failures.append(f"{key}: LEAVES the live list unrecorded ({reason}; {age_h:.0f} h old) — the source never answered 404, so no gap marker "
                        f"was written. Check by hand: extra_models.py work --only {model} --cycle {cycle:%Y%m%d%H}")
    elif age_h >= keep_h and outcome == "skipped":
        waiting.append(f"{key}: past {cfg['source']}'s ~{keep_h} h retention ({age_h:.0f} h old), not tried this run ({reason}); not recorded as lost (unconfirmed)")
    elif age_h >= keep_h:
        failures.append(f"{key}: {reason} — {age_h:.0f} h old, past {cfg['source']}'s ~{keep_h} h retention; the source did not answer 404, so no gap marker (asked again next run)")
    elif loud:
        failures.append(f"{key}: still not archived {age_h:.0f} h after the cycle ({reason}); {left:.0f} h left before {cfg['source']} deletes it")
    else:
        waiting.append(f"{key}: {reason} (age {age_h:.1f} h; retried every hour; failure from {loud_after_h(cfg):.0f} h)")
    red = bool(failures) and failures[-1].startswith(f"{key}:")
    log(f"  {'✗' if red else '…'} {(failures if red else waiting)[-1]}")


def range_cycles(spec: str, hours) -> list[datetime]:
    """'20241101-20250430,20251101-20260430' → every cycle in those days, newest first."""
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


def main() -> int:
    a = sys.argv[1:]
    if "--probe" in a:
        probe_gmax()
        return 0
    if not a:
        print(__doc__)
        return 2
    work, dry = Path(a[0]), "--dry-run" in a
    only = a[a.index("--only") + 1] if "--only" in a else None
    if only and only not in MODELS:
        log(f"unknown model {only}; one of {', '.join(MODELS)}")
        return 2
    started = time.time()
    resorts = [r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"] if r.get("latlon") or r.get("nws")]
    for r in resorts:
        r["latlon"] = r.get("latlon") or r.get("nws")
    done = set()
    if os.environ.get("R2_BUCKET") and not dry:
        r = bucket("ls", f"s3://{os.environ['R2_BUCKET']}/extra-models/done/")
        if r.returncode and (r.returncode != 1 or r.stderr.strip()):
            raise RuntimeError(f"listing done markers failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
        done = {l.split()[-1][:-5] for l in r.stdout.splitlines() if l.strip().endswith(".json")}
    now = datetime.now(timezone.utc)
    gh = os.environ.get("GITHUB_RUN_ID", "local")
    fetched_at = iso(now)
    ok, waiting, failures = [], [], []
    for model, cfg in MODELS.items():
        if only and only not in (model, cfg.get("base")):
            continue
        if "--range" in a:
            if "base" in cfg:
                continue   # no gust backfill yet
            if model != "hrrr":
                raise SystemExit(f"--range is for hrrr only ({model} has no history to backfill)")
            cands = range_cycles(a[a.index("--range") + 1], cfg["cycles"])
        elif "--cycle" in a:
            cands = [datetime.strptime(a[a.index("--cycle") + 1], "%Y%m%d%H").replace(tzinfo=timezone.utc)]
        else:
            days = cfg["keep_days"]
            # LOST_MARGIN_DAYS beyond the source's retention: a cycle must not fall out of this list unarchived and unrecorded
            # (a skipped run or a time-limit skip near the end would otherwise lose it silently). Past retention it is asked for
            # again (at most past_cap per run); a 404 records it as a gap, anything else is reported and never marked, and a
            # cycle about to leave the list unrecorded fails the run (see `unresolved`).
            cands = sorted({datetime(d.year, d.month, d.day, h, tzinfo=timezone.utc)
                            for d in (now - timedelta(days=i) for i in range(days + LOST_MARGIN_DAYS + 1)) for h in cfg["cycles"]}, reverse=True)
            cands = [c for c in cands if timedelta(hours=cfg["ready_h"]) < now - c < timedelta(days=days + LOST_MARGIN_DAYS)
                     and f"{model}-{c:%Y%m%d%H}" not in done and c >= cfg.get("since", c)]
            age = lambda c: (now - c).total_seconds() / 3600
            # Order: cycles inside retention that are close to deletion (oldest first, so the time limit never starves them),
            # then the young ones (newest first: days 1-3 freshness), then cycles PAST retention, newest first, at most past_cap.
            inside = [c for c in cands if age(c) < days * 24]
            past = sorted((c for c in cands if age(c) >= days * 24), reverse=True)
            inside.sort(key=lambda c: (0, c) if age(c) >= loud_after_h(cfg) else (1, now - c))
            cap = cfg["past_cap"]
            if len(past) > cap:
                log(f"  {model}: {len(past)} unarchived cycles past {cfg['source']}'s retention; trying the newest {cap} this run (past_cap), "
                    f"deferring {len(past) - cap} to later runs")
                for c in past[cap:]:
                    unresolved(model, cfg, f"{model}-{c:%Y%m%d%H}", c, age(c), True, True,
                               f"deferred by the per-run cap of {cap} past-retention cycles", failures, waiting, work, dry, outcome="skipped")
            cands = inside + past[:cap]
        for cycle in cands:
            key = f"{model}-{cycle:%Y%m%d%H}"
            if key in done:
                continue
            age_h = (now - cycle).total_seconds() / 3600
            live = "--range" not in a and "--cycle" not in a   # only live hourly runs age cycles toward "loud"
            loud = live and age_h >= loud_after_h(cfg)
            if time.time() - started > TIME_LIMIT_S - 5 * 60:
                unresolved(model, cfg, key, cycle, age_h, live, loud, "run time limit reached before this cycle (next run continues)", failures, waiting, work, dry, outcome="skipped")
                continue
            t = time.time()
            cfg_run = {**cfg, "salvage": loud}
            log(f"  {key}: (age {age_h:.1f} h)")
            GAPS.clear()
            try:
                SERVED.clear()
                ids, pts, members = COLLECT[model](cfg_run, cycle, resorts, started + TIME_LIMIT_S)
                base = cfg.get("base", model)
                host = SERVED.get("host") if base == "hrdps" else None
                # Provenance: every row of a cycle read from the fallback mirror carries "-hpfx" in its run_id; the done marker and
                # the run summary name the host. One host per cycle, never mixed.
                tag = "-hpfx" if host and host != "dd.weather.gc.ca" else ""
                run_id = f"{cycle:%Y-%m-%dT%H%M}Z-{model}-sfc{tag}-{gh}"
                rows = to_rows(model, cfg, cycle, ids, pts, members, fetched_at, run_id)
                d = work / run_id
                (d / "rows").mkdir(parents=True, exist_ok=True)
                with gzip.open(d / "rows" / f"{cfg['source']}.ndjson.gz", "wt") as f:
                    for r in rows:
                        f.write(json.dumps(r) + "\n")
                subprocess.run([sys.executable, str(ROOT / "scripts/archive/to_parquet.py"), str(d / "rows"),
                                str(d / "up/archive"), run_id, cycle.strftime("%Y-%m")], check=True)
                if not dry:
                    b = os.environ["R2_BUCKET"]
                    r = bucket("cp", str(d / "up"), f"s3://{b}/", "--recursive")
                    if r.returncode:
                        raise RuntimeError(f"upload failed: {r.stderr[-300:]}")
                    (d / "done.json").write_text(json.dumps({"cycle": iso(cycle), "rows": len(rows), "run_id": run_id, "host": host, "unverified_files": SERVED.get("unverified")}))
                    r = bucket("cp", str(d / "done.json"), f"s3://{b}/extra-models/done/{key}.json")
                    if r.returncode:
                        raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")
                ok.append(f"{key}: {len(rows)} rows in {time.time() - t:.0f} s" + (" (dry run)" if dry else "")
                          + (f" — served by {host} (fallback mirror: dd.weather.gc.ca unreachable for this cycle)" if tag else "")
                          + (f" — {SERVED['unverified']} files UNVERIFIED (the server stated no size for them)" if SERVED.get("unverified") else "")
                          + (f" — CAUGHT UP, {age_h:.1f} h after the cycle (earlier hourly runs could not collect it)" if live and not dry and age_h >= cfg["ready_h"] + 1 else ""))
                log(f"  ✓ {ok[-1]}")
                if base == "hrdps" and GAPS:
                    failures.append(f"{key}: archived WITH {len(GAPS)} MISSING FILES (first: {GAPS[0]}) — the Datamart never had them; "
                                    f"those blocks are absent (not zero). Cycle was {age_h:.0f} h old, source keeps ~{cfg['keep_days'] * 24} h.")
                if dry:
                    break
            except FileNotFoundError as e:
                if "--range" in a and not dry and isinstance(e, NotOnSource):
                    # A past cycle that AWS doesn't have will never appear: mark it so the
                    # backfill can finish, and list it (gaps stay gaps, never zeros).
                    m = work / f"{key}.missing.json"
                    m.parent.mkdir(parents=True, exist_ok=True)
                    m.write_text(json.dumps({"cycle": iso(cycle), "missing": str(e)}))
                    r = bucket("cp", str(m), f"s3://{os.environ['R2_BUCKET']}/extra-models/done/{key}.json")
                    if r.returncode:
                        raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")
                    ok.append(f"{key}: NOT ON AWS — recorded as a gap")
                else:
                    unresolved(model, cfg, key, cycle, age_h, live, loud, f"not collectable yet: {e}", failures, waiting, work, dry,
                               outcome="absent" if isinstance(e, NotOnSource) else "error")
            except FetchError as e:
                if e.kind == "404" and live:
                    unresolved(model, cfg, key, cycle, age_h, live, loud, f"not collectable: {e}", failures, waiting, work, dry, outcome="absent")
                elif not e.transient and live and age_h >= cfg["keep_days"] * 24 - 1:
                    unresolved(model, cfg, key, cycle, age_h, live, loud, f"{e.kind} error: {e}", failures, waiting, work, dry)   # loud; never a loss record (not a 404)
                elif not e.transient:
                    failures.append(f"{key}: {e}")   # a 4xx is a bug or a permission change, not weather
                    log(f"  ✗ {key}: {e}")
                elif not live:
                    failures.append(f"{key}: source unreachable ({e.kind}): {e}")
                    log(f"  ✗ {failures[-1]}")
                else:
                    unresolved(model, cfg, key, cycle, age_h, live, loud, f"source unreachable ({e.kind}): {e}", failures, waiting, work, dry)
            except TimeoutError:
                unresolved(model, cfg, key, cycle, age_h, live, loud, "run time limit hit while collecting it", failures, waiting, work, dry, outcome="skipped")
            except Exception as e:
                if live and age_h >= cfg["keep_days"] * 24 - 1:
                    unresolved(model, cfg, key, cycle, age_h, live, loud, f"error: {e}", failures, waiting, work, dry)   # loud; never a loss record (not a 404)
                else:
                    failures.append(f"{key}: {e}")
                    log(f"  ✗ {key}: {e}")
    if NET_STATS:
        ok.append("HRDPS network: " + ", ".join(f"{k}={v}" for k, v in sorted(NET_STATS.items())) + " (retries = sleeps before a retry; recovered = served after a failure; gave_up = files that used all tries)")
    report = "\n".join(["More models (HRRR precip, HRDPS, AIGEFS):"] + [f"  ✓ {o}" for o in ok]
                       + [f"  … {w}" for w in waiting] + [f"  ✗ {f}" for f in failures]
                       + ([] if ok or waiting or failures else ["  nothing new"]))
    if "--range" in a and not dry and not failures and not waiting:
        report += "\nBACKFILL COMPLETE — disable the backfill workflow"
    log("\n" + report)
    if waiting and os.environ.get("GITHUB_ACTIONS"):
        print("::warning title=extra-models cycles waiting (will retry)::" + " | ".join(waiting)[:600].replace("\n", " "))
    work.mkdir(parents=True, exist_ok=True)
    (work / "failures.txt").write_text("".join(f"✗ {f}\n" for f in failures))   # read by the workflow's issue step (a step cannot read another step's summary)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### More models\n\n```\n{report}\n```\n")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
