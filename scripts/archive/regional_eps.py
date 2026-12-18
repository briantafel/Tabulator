#!/usr/bin/env python3
"""Regional European ensembles, straight from the weather services (free).

    python3 scripts/archive/regional_eps.py <workDir> [--dry-run [--recheck]] [--only MODEL[,MODEL…]]

--recheck (dry runs only): also re-read each model's newest already-archived run, ignoring its done markers, to
check a code change against a known row count. Nothing is uploaded.

Added 2026-11-11 (claude/lean-data-plan.md). Both services keep files for
only ~24 hours, so a model run we don't collect is lost for good. Each
invocation looks for every target run that is complete and not yet archived
(done markers in the bucket), so a late or skipped invocation loses nothing
while the run is still on the server.

Models (source / model):
  dwd-icon-eps / icon-eu-eps    DWD ICON-EU-EPS, 40 members, 00z+12z to 120 h
  dwd-icon-eps / icon-d2-eps    DWD ICON-D2-EPS, 20 members, 03z (45 h) + 15z (27 h)
  meteoswiss-icon-eps / icon-ch2-eps   MeteoSwiss ICON-CH2-EPS, 21 members + ctrl, 00z+12z to 120 h
  meteoswiss-icon-eps / icon-ch1-eps   MeteoSwiss ICON-CH1-EPS, 11 members + ctrl, 00z+12z to 33 h

Only our resort points are kept. Each resort uses the model's nearest grid
cell, if one lies within the model's domain (MAX_KM); elevation_m is that
cell's own surface height, so temperatures are the model's at the model's
height (no downscaling). Rows are 6-hour blocks aligned to 00/06/12/18 UTC,
with the same variable names as open-meteo-ensemble where the meaning is the
same, plus snow_we (the model's own snowfall, water equivalent, mm).
issued_at is the model run time (exact).

Licences: DWD open data (attribution "Deutscher Wetterdienst"); MeteoSwiss
Open Government Data ("Source: MeteoSwiss").

Upper-air profiles (added 2026-11-11, claude/upper-air-plan.md): after the
surface pass, a second pass archives each run's vertical profile at the
resort cells, separately (own run_id suffix "-prof", own done marker
"<model>+profile-<run>"), so a profile problem never costs the surface rows
and a failed profile retries while the files are still up. These fields are
the only free 1–2 km ensemble profiles for the Alps and are unrecoverable
after ~24 h. Rows are INSTANTS (valid_start == valid_end, period_label
"instant") at 00/06/12/18 UTC:
  DWD          t_<p>hpa (°C), rh_<p>hpa (%, D2) or q_<p>hpa (g/kg, EU),
               z_<p>hpa (m, from fi / g0) at PROFILE_LEVELS present on the server
  MeteoSwiss   freezing_level (m, HZEROCL) and snow_limit (m, SNOWLMT) when the
               STAC offers them; the run also logs every variable the STAC has,
               so pressure-level T/RELHUM/FI can be added once their layout is known.

FAIL LOUDLY: a target run that is on the server but cannot be collected makes
the exit code non-zero. Missing variables are logged; missing precipitation
fails the run. A profile variable the model is expected to have (PROFILE_VARS)
that is not on the server fails the run. A run that was never archived and has
aged out of the server's window is reported LOST, as a failure, by the first
invocation that sees it (marker regional/lost/<key>.json stops repeats).

Time (2026-12-18): one slow-DWD invocation took 15 min per ICON-EU variable and
the 60-minute job timeout cancelled it mid-run, losing everything it had read.
Now every fetch loop stops at HARD_STOP_S (before the job timeout), and each
surface variable, once read, is checkpointed (regional/partial/<run key>/ in the
bucket), so the next invocation resumes where this one stopped instead of
starting over. A carried-over run is listed as waiting, and fails loudly as LOST
if it is still unarchived when it leaves the server's window.

DWD pressure levels (fixed 2026-12-18, probe run 50293299333): they live at
<model>/p/<VAR>/lvt1/100/lv1/<Pa>/r/<run>/e/<member>/s/PT<lll>H00M.grib2
(level type 100 = isobaric, level folder in Pa; lvt1/150/ = model levels). From
2026-12-04 to 2026-12-18 the pass read "100" and "150" as hPa and collected no
profiles; those runs are gone from the server (see LOST_TRACKING_FROM).
"""
from __future__ import annotations

import bz2
import gzip
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
T0 = time.time()
UA = "tabulator-archive/1.0 (+https://github.com/briantafel/tabulator)"
PARSER_VERSION = "regional-eps-1"
PROFILE_PARSER_VERSION = "regional-eps-profile-1"
G0 = 9.80665
# Levels we take when a server publishes them (resort tiers ~500–4000 m, 500 hPa for the dendritic layer, 300 hPa
# for the jet). DWD publishes only a subset: see PROFILE_EXPECTED_LEVELS, which must all be present.
PROFILE_LEVELS = (1000, 975, 950, 925, 900, 850, 800, 750, 700, 650, 600, 500, 300)
# our profile var → (DWD dir, row prefix, unit, transform)
DWD_PROFILE = {
    "t": ("t", "t", "C", lambda a: a - 273.15),
    "relhum": ("relhum", "rh", "%", lambda a: a),
    "qv": ("qv", "q", "g/kg", lambda a: a * 1000.0),
    "fi": ("fi", "z", "m", lambda a: a / G0),
}
# Pressure levels DWD publishes (probe run 50293299333, 2026-12-18) — NOT the full 500–1000 hPa column:
#   ICON-D2-EPS  T, RELHUM, FI (and U, V) at 1000, 975, 950, 850, 700, 500 hPa only
#   ICON-EU-EPS  T, FI (and U, V) at 850, 500, 300 hPa only; no humidity on pressure levels
# Every listed variable must be present at every listed level for every synoptic lead up to profile_max_lead, or the
# run fails (no done marker): fewer rows are never archived as if complete.
PROFILE_VARS = {"icon-eu-eps": ("t", "fi"), "icon-d2-eps": ("t", "relhum", "fi")}
PROFILE_EXPECTED_LEVELS = {"icon-eu-eps": (850, 500, 300), "icon-d2-eps": (1000, 975, 950, 850, 700, 500)}
# Deliberately NOT collected, each with a reason and the date it was decided. Printed in every run summary.
NOT_COLLECTED = {
    "icon-eu-eps humidity on pressure levels": (
        "DWD publishes no RELHUM for ICON-EU-EPS (p/RELHUM/ 404) and QV only on model levels 72-74 (probe run 50293299333)",
        "2026-12-18"),
    "icon-eu-eps / icon-d2-eps pressure-level wind (U, V)": (
        "published at the same levels but never archived by this pass; ridge wind comes from upper-air.yml (HRRR, GEFS, IFS)",
        "2026-12-18"),
}
for _k, _v in NOT_COLLECTED.items():
    if not (isinstance(_v, tuple) and len(_v) == 2 and _v[0] and re.fullmatch(r"\d{4}-\d{2}-\d{2}", _v[1] or "")):
        raise SystemExit(f"NOT_COLLECTED entry '{_k}' needs a reason and a YYYY-MM-DD date")
# LOST tracking (a run never archived and now older than the server keeps it) covers runs issued from this time on.
# Earlier DWD profile runs (issued 2026-12-04 to 2026-12-17; pressure-level path misread) are a known, documented gap
# (archive/dictionary.yaml): they had aged off the server before this fix could run. It never downgrades a failure
# of a run that is still on the server: the profile pass fails any run it cannot collect, whatever its issue time.
LOST_TRACKING_FROM = datetime(2026, 12, 18, 0, tzinfo=timezone.utc)
LOST_LOOKBACK_H = 10 * 24  # runs older than this are not looked at again

# MeteoSwiss single-level heights; fills (≤ −900 or ≥ 9000) are dropped.
CH_PROFILE = {"HZEROCL": ("freezing_level", "m"), "SNOWLMT": ("snow_limit", "m")}
CH_NAMES = {n for n, _ in CH_PROFILE.values()}
# MeteoSwiss writes 9999 where there is no 0 °C level / no snow limit (first live
# run 2026-11-11: up to half of SNOWLMT values); the plausibility gate caught it.
TIME_LIMIT_S = 50 * 60   # no new model run is started after this
HARD_STOP_S = 52 * 60    # a run in progress stops here (job timeout is 60 min, incl. ~2 min setup); work so far is kept
WINDOW_H = 23            # runs younger than this are looked for on the server; older and unarchived = LOST
# A LOST run is reported by whichever invocation first sees it, then a marker regional/lost/<key>.json stops repeats.


class OutOfTime(Exception):
    """A run in progress reached HARD_STOP_S; it is carried over to the next invocation."""


def check_deadline(deadline: float | None) -> None:
    if deadline is not None and time.time() > deadline:
        raise OutOfTime("stopped at the time limit")
BLOCK_H = 6

# DWD reorganised its open data after 2026-12-03 (the old /weather/nwp/<model>/grib/<HH>/<var>/ tree is gone, 404).
# New layout, one uncompressed file per member per lead:
#   <DWD>/<model>/p/<VARIABLE>/r/<YYYY-MM-DDTHH:00>/e/<member>/s/PT<lll>H00M.grib2
# Pressure levels: <DWD>/<model>/p/<VAR>/lvt1/100/lv1/<Pa>/r/<run>/e/<member>/s/… (confirmed by probe run 50293299333,
# 2026-12-18; lvt1/150/lv1/<n>/ are model levels). Constants: <DWD>/<model>/p/CLAT/r/<run>/e/…/…grib2
DWD = "https://opendata.dwd.de/weather/nwp/v1/m"
STAC = "https://data.geo.admin.ch/api/stac/v1/search"

# Variables: our name → (DWD dir, MeteoSwiss name). Accumulated ones are
# differenced lead to lead.
VARS = {
    "tot_prec": ("tot_prec", "TOT_PREC", True),
    "snow_gsp": ("snow_gsp", "SNOW_GSP", True),
    "snow_con": ("snow_con", "SNOW_CON", True),
    "t_2m": ("t_2m", "T_2M", False),
    "u_10m": ("u_10m", "U_10M", False),
    "v_10m": ("v_10m", "V_10M", False),
}
REQUIRED = {"tot_prec"}

MODELS = {
    "icon-eu-eps": dict(source="dwd-icon-eps", kind="dwd", runs=(0, 12), max_km=25.0, profile_max_lead=72, members=40,
                        leads=lambda h: list(range(0, 49)) + list(range(51, 73, 3)) + list(range(78, 121, 6))),
    # ~37 MB per file: no wind here (the EU and Swiss models carry it).
    "icon-d2-eps": dict(source="dwd-icon-eps", kind="dwd", runs=(3, 15), max_km=5.0, profile_max_lead=48, members=20,
                        vars=("tot_prec", "snow_gsp", "snow_con", "t_2m"),
                        leads=lambda h: list(range(0, 46 if h == 3 else 28))),
    # MeteoSwiss publishes no SNOW_CON (checked 2026-11-11), so its snow_we is grid-scale snow by definition
    # (archive/dictionary.yaml); that is the model's whole snowfall field here, not a partial sum.
    "icon-ch2-eps": dict(source="meteoswiss-icon-eps", kind="ch", collection="ch.meteoschweiz.ogd-forecasting-icon-ch2",
                         runs=(0, 12), max_km=5.0, profile_max_lead=120, leads=lambda h: list(range(0, 121)),
                         vars=("tot_prec", "snow_gsp", "t_2m", "u_10m", "v_10m"), snow_parts=("snow_gsp",)),
    "icon-ch1-eps": dict(source="meteoswiss-icon-eps", kind="ch", collection="ch.meteoschweiz.ogd-forecasting-icon-ch1",
                         runs=(0, 12), max_km=3.0, profile_max_lead=33, leads=lambda h: list(range(0, 34)),
                         vars=("tot_prec", "snow_gsp", "t_2m", "u_10m", "v_10m"), snow_parts=("snow_gsp",)),
}
SNOW_PARTS = ("snow_gsp", "snow_con")  # DWD: snow_we = grid-scale + convective; both are required


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def http(url: str, data: bytes | None = None, retries: int = 3, timeout: int = 60) -> bytes:
    last = None
    for attempt in range(retries + 1):
        if attempt:
            time.sleep(5 * attempt)
        try:
            req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, **({"Content-Type": "application/json"} if data else {})})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                raise
            last = e
        except Exception as e:  # network fault: retry
            last = e
    raise RuntimeError(f"{url}: {last}")


# ---------------------------------------------------------------- bucket
def bucket_cmd(*args: str) -> subprocess.CompletedProcess:
    endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    return subprocess.run(["aws", "s3", *args, "--endpoint-url", endpoint] + ([] if args[:1] == ("ls",) else ["--only-show-errors"]),
                          capture_output=True, text=True)


def done_markers(prefix: str = "done") -> set[str]:
    """Keys of the <key>.json markers under regional/<prefix>/ (done, lost, partial-failed)."""
    if not os.environ.get("R2_BUCKET"):
        return set()
    r = bucket_cmd("ls", f"s3://{os.environ['R2_BUCKET']}/regional/{prefix}/")
    # 2026-11-11: this listing passed --only-show-errors, which `aws s3 ls` rejects, so it
    # returned nothing and every run re-collected (and re-archived) everything. `ls` of an
    # empty prefix exits 1 with no stderr; anything else is a real failure.
    if r.returncode and (r.returncode != 1 or r.stderr.strip()):
        raise RuntimeError(f"listing done markers failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")
    return {line.split()[-1][:-5] for line in r.stdout.splitlines() if line.strip().endswith(".json")}


def put_marker(prefix: str, key: str, payload: dict) -> bool:
    """Write regional/<prefix>/<key>.json. False if it could not be written."""
    if not os.environ.get("R2_BUCKET"):
        return False
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(payload, f)
    r = bucket_cmd("cp", f.name, f"s3://{os.environ['R2_BUCKET']}/regional/{prefix}/{key}.json")
    os.unlink(f.name)
    if r.returncode:
        log(f"    marker regional/{prefix}/{key}.json not written (exit {r.returncode}): {r.stderr.strip()[-200:]}")
    return r.returncode == 0


def drop_marker(prefix: str, key: str) -> None:
    if os.environ.get("R2_BUCKET"):
        bucket_cmd("rm", f"s3://{os.environ['R2_BUCKET']}/regional/{prefix}/{key}.json")


# ---------------------------------------------------------------- GRIB
def natural_order(gid, vals):
    """Values in the same order as eccodes' latitudes/longitudes.

    NBM (scanningMode 80) stores every other row in reverse ("alternativeRowScanning").
    eccodes returns the coordinates in natural order but the values as stored, so
    without this every odd row read its value from the mirrored column (found
    2026-11-18: 2 m temperature alternated -1 / +10.6 °C down the column through Alta).
    """
    import eccodes
    try:
        alt = eccodes.codes_get(gid, "alternativeRowScanning")
    except Exception:
        return vals
    if not alt:
        return vals
    if eccodes.codes_get(gid, "jPointsAreConsecutive"):
        raise RuntimeError("alternativeRowScanning with column-major points is not handled")
    nx = eccodes.codes_get(gid, "Nx") if eccodes.codes_is_defined(gid, "Nx") else eccodes.codes_get(gid, "Ni")
    a = np.array(vals, copy=True).reshape(-1, nx)
    a[1::2] = a[1::2, ::-1]
    return a.ravel()


def grib_messages(raw: bytes):
    """Yield (keys, values) for every message in a GRIB file's bytes."""
    import eccodes
    with tempfile.NamedTemporaryFile(suffix=".grib2") as f:
        f.write(raw)
        f.flush()
        with open(f.name, "rb") as fh:
            while True:
                gid = eccodes.codes_grib_new_from_file(fh)
                if gid is None:
                    break
                try:
                    keys = {}
                    for k in ("shortName", "perturbationNumber", "typeOfEnsembleForecast", "numberOfDataPoints",
                              "typeOfLevel", "level"):
                        try:
                            keys[k] = eccodes.codes_get(gid, k)
                        except Exception:
                            keys[k] = None
                    yield keys, natural_order(gid, eccodes.codes_get_values(gid))
                finally:
                    eccodes.codes_release(gid)


def nearest_cells(clat: np.ndarray, clon: np.ndarray, resorts: list[dict], max_km: float) -> dict[str, tuple[int, float]]:
    if np.nanmax(np.abs(clat)) <= math.pi + 0.01:  # radians
        clat, clon = np.degrees(clat), np.degrees(clon)
    lat_r, lon_r = np.radians(clat), np.radians(clon)
    out = {}
    for r in resorts:
        la, lo = r["latlon"]
        if not (clat.min() - 1 <= la <= clat.max() + 1 and clon.min() - 1 <= lo <= clon.max() + 1):
            continue
        p, q = math.radians(la), math.radians(lo)
        d = 2 * 6371.0 * np.arcsin(np.sqrt(np.sin((lat_r - p) / 2) ** 2 + np.cos(p) * np.cos(lat_r) * np.sin((lon_r - q) / 2) ** 2))
        i = int(np.nanargmin(d))
        if d[i] <= max_km:
            out[r["id"]] = (i, float(d[i]))
    return out


# ---------------------------------------------------------------- DWD
NOTES: list[str] = []  # every non-200 listing seen, so a failure names the URL (never a bare "not found")


def ls(url: str) -> list[str] | None:
    """Entries of an Apache directory index (names relative to url), or None on a 403/404 (noted)."""
    try:
        html = http(url).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        NOTES.append(f"HTTP {e.code} {url}")
        return None
    return [h for h in re.findall(r'href="([^"?#]+)"', html) if not h.startswith(("/", ".", "http"))]


def member_of(url: str, keys: dict) -> int:
    """Member number: the folder in the DWD path (.../e/<member>/...) is authoritative; otherwise the GRIB keys."""
    m = re.search(r"/e/(\d+)/", url)
    if m:
        return int(m.group(1))
    n = keys.get("perturbationNumber")
    member = 0 if n is None or keys.get("typeOfEnsembleForecast") in (0, 1) and n == 0 else int(n)
    if "ctrl" in url.split("?")[0].split("/")[-1].lower():
        member = 0
    return member


def dwd_member_files(base: str, members: int) -> tuple[dict[int, list[str]], int]:
    """base = .../r/<run>/e/ → ({lead: [url per member]}, n_members_seen). Only leads that every member has
    are returned: a half-published lead is missing, never a partial ensemble."""
    names = ls(base)
    if not names:
        return {}, 0
    mem = sorted(n for n in names if re.fullmatch(r"\d+/", n))
    with ThreadPoolExecutor(max_workers=16) as pool:
        listings = list(pool.map(lambda m: (m, ls(f"{base}{m}s/") or []), mem))
    leads: dict[int, list[str]] = {}
    for m, files in listings:
        for f in files:
            g = re.fullmatch(r"PT(\d{3})H00M\.grib2", f)
            if g:
                leads.setdefault(int(g.group(1)), []).append(f"{base}{m}s/{f}")
    return {l: u for l, u in leads.items() if len(u) >= members}, len(mem)


def dwd_files(model: str, rt: datetime, var: str, members: int) -> dict[int, list[str]]:
    """lead → [file URL per member] for one variable of the run `rt` currently on the server."""
    files, seen = dwd_member_files(f"{DWD}/{model}/p/{var.upper()}/r/{rt:%Y-%m-%dT%H:00}/e/", members)
    if files:
        log(f"    {var}: {len(files)} complete leads, {seen} member folders")
    return files


def first_grib(url: str, run_dir: str, depth: int = 6) -> str | None:
    """Walk down a directory tree to the first GRIB file, preferring this run's folder."""
    names = ls(url)
    if not names:
        return None
    grib = sorted(n for n in names if n.endswith((".grib2", ".grib2.bz2")))
    if grib:
        return url + grib[0]
    dirs = sorted(n for n in names if n.endswith("/"))
    if not dirs or depth == 0:
        return None
    return first_grib(url + (run_dir if run_dir in dirs else dirs[-1]), run_dir, depth - 1)


_CONSTS: dict[str, dict] = {}


def dwd_constants(model: str, rt: datetime) -> dict[str, np.ndarray]:
    """Grid cell centres and surface height (time-invariant files; read once per invocation)."""
    if model in _CONSTS:
        return _CONSTS[model]
    out = {}
    for var in ("clat", "clon", "hsurf"):
        url = first_grib(f"{DWD}/{model}/p/{var.upper()}/r/", f"{rt:%Y-%m-%dT%H:00}/")
        if not url:
            log(f"    constants: no {var} file found under {DWD}/{model}/p/{var.upper()}/r/")
            continue
        raw = http(url)
        raw = bz2.decompress(raw) if url.endswith(".bz2") else raw
        for _, vals in grib_messages(raw):
            out[var] = vals
            break
        log(f"    constants: {var} from {url.split('/p/')[1]} ({len(out.get(var, []))} cells)")
    if {"clat", "clon", "hsurf"} <= set(out):
        _CONSTS[model] = out
    return out


def ch_items(collection: str, ref: datetime, variable: str, perturbed: bool) -> dict[int, str]:
    """lead hour → asset href, for one variable of one run."""
    body = {"collections": [collection], "forecast:reference_datetime": ref.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "forecast:variable": variable, "forecast:perturbed": perturbed, "limit": 200}
    out, url, data = {}, STAC, json.dumps(body).encode()
    t = time.time()
    pages = 0
    while url:
        pages += 1
        if pages > 50:
            raise RuntimeError(f"STAC search for {variable} paged past 50 pages — the filter is not being applied")
        page = json.loads(http(url, data=data))
        for f in page.get("features", []):
            h = f.get("properties", {}).get("forecast:horizon", "")
            m = re.match(r"P(\d+)DT(\d+)H", h)
            if not m:
                continue
            lead = int(m.group(1)) * 24 + int(m.group(2))
            # hrefs are pre-signed (…grib2?AWSAccessKeyId=…): match the asset
            # name / path, not the end of the URL.
            for name, a in f.get("assets", {}).items():
                if name.endswith(".grib2") or a.get("href", "").split("?")[0].endswith(".grib2"):
                    out[lead] = a["href"]
        nxt = [l for l in page.get("links", []) if l.get("rel") == "next"]
        if nxt:
            # The next link carries only the cursor: MERGE it into the original
            # body (as MeteoSwiss's meteodata-lab does), or the filters are lost.
            url, data = nxt[0]["href"], json.dumps({**body, **(nxt[0].get("body") or {})}).encode()
        else:
            url = None
    log(f"    STAC {variable} {'perturbed' if perturbed else 'ctrl'}: {len(out)} leads, {pages} page(s), {time.time() - t:.1f} s")
    return out


def ch_constants(collection: str) -> dict[str, np.ndarray]:
    assets = json.loads(http(f"https://data.geo.admin.ch/api/stac/v1/collections/{collection}/assets"))
    out = {}
    for a in assets.get("assets", []):
        if a.get("id", "").startswith("horizontal_constants") and a["id"].endswith(".grib2"):
            for keys, vals in grib_messages(http(a["href"])):
                sn = (keys.get("shortName") or "").lower()
                if sn in ("tlat", "clat", "lat", "nlat"):
                    out.setdefault("clat", vals)
                elif sn in ("tlon", "clon", "lon", "nlon"):
                    out.setdefault("clon", vals)
                elif sn in ("hsurf", "h", "orog", "z"):
                    out.setdefault("hsurf", vals)
                log(f"    constants: {keys.get('shortName')} ({len(vals)} values)")
    return out


# ---------------------------------------------------------------- checkpoints (2026-12-18)
def save_partial(path: Path, ids: list[str], leads: dict, s: dict) -> None:
    """One variable's values at the resort cells, s[member][lead] = array over ids, as a dense .npz."""
    members = sorted(s)
    lead_list = sorted(leads)
    data = np.full((len(members), len(lead_list), len(ids)), np.nan)
    present = np.zeros((len(members), len(lead_list)), bool)
    for i, m in enumerate(members):
        for j, l in enumerate(lead_list):
            if l in s[m]:
                data[i, j] = s[m][l]
                present[i, j] = True
    path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, ids=np.array(ids), members=np.array(members), leads=np.array(lead_list),
                        data=data, present=present)


def load_partial(path: Path, ids: list[str], leads: dict) -> dict | None:
    """The saved series if it was read for the same resort cells and the same complete leads; else None (re-read)."""
    if not path.exists():
        return None
    try:
        z = np.load(path)
        if list(z["ids"]) != ids or sorted(int(l) for l in z["leads"]) != sorted(leads):
            log(f"    checkpoint {path.name}: resorts or leads differ from this run, re-reading")
            return None
        n_files = min(len(u) for u in leads.values())
        if len(z["members"]) < n_files:
            log(f"    checkpoint {path.name}: {len(z['members'])} members, the server has {n_files}, re-reading")
            return None
        s: dict[int, dict[int, np.ndarray]] = {}
        for i, m in enumerate(z["members"]):
            for j, l in enumerate(z["leads"]):
                if z["present"][i, j]:
                    s.setdefault(int(m), {})[int(l)] = z["data"][i, j]
        return s
    except Exception as e:  # a damaged checkpoint is re-read, never trusted
        log(f"    checkpoint {path.name} unreadable ({e}), re-reading")
        return None


def bucket_partial(action: str, key: str, local: Path) -> bool:
    """get / put / drop the checkpoints of one run in the bucket. True if it worked (or there is no bucket).
    A failed put means the run is NOT resumable: main() warns, and fails if it happens again for the same run."""
    if not os.environ.get("R2_BUCKET"):
        return True
    remote = f"s3://{os.environ['R2_BUCKET']}/regional/partial/{key}/"
    if action == "get":
        r = bucket_cmd("cp", remote, str(local), "--recursive")
    elif action == "put":
        r = bucket_cmd("cp", str(local), remote, "--recursive")
    else:
        r = bucket_cmd("rm", remote, "--recursive")
    if r.returncode:
        log(f"    note: checkpoint {action} for {key} failed (exit {r.returncode}): {r.stderr.strip()[-200:]}")
    return r.returncode == 0


def checkpoint_verdict(key: str, put_failed: bool, failed_before: bool) -> tuple[str | None, str]:
    """A failed checkpoint upload makes the run not resumable: a warning the first time (and a partial-failed marker),
    a failure if the same run's upload also failed in an earlier invocation. ("cleared", …) drops an old marker."""
    msg = f"{key}: checkpoint upload failed — this run is NOT resumable from this invocation"
    if put_failed:
        return ("failure", msg + " (also failed in an earlier invocation)") if failed_before else ("warning", msg)
    return ("cleared", "") if failed_before else (None, "")


# ---------------------------------------------------------------- one model run
def collect_run(model: str, cfg: dict, run_time: datetime, resorts: list[dict], files_by_var: dict, consts: dict,
                fetched_at: str, run_id: str, partial: Path | None = None, deadline: float | None = None,
                on_var=None) -> list[dict]:
    """partial: folder of per-variable checkpoints for this run (read if present, written after each variable).
    deadline: raise OutOfTime once passed (checked between file chunks). on_var(): called after a checkpoint is written."""
    if "clat" not in consts or "clon" not in consts:
        raise RuntimeError("grid coordinates not found")
    cells = nearest_cells(consts["clat"], consts["clon"], resorts, cfg["max_km"])
    if not cells:
        raise RuntimeError("no resort inside the model domain")
    log(f"  {model} {run_time:%Y-%m-%d %H}z: {len(cells)} resorts in domain: {', '.join(sorted(cells))}")
    idx = np.array([c[0] for c in cells.values()])
    ids = list(cells.keys())
    hs = consts.get("hsurf")
    lat_deg = np.degrees(consts["clat"]) if np.nanmax(np.abs(consts["clat"])) <= math.pi + 0.01 else consts["clat"]
    lon_deg = np.degrees(consts["clon"]) if np.nanmax(np.abs(consts["clon"])) <= math.pi + 0.01 else consts["clon"]

    # series[var][member][lead] = array over resorts
    series: dict[str, dict[int, dict[int, np.ndarray]]] = {}

    def fetch(url: str) -> bytes:  # network and bz2 release the GIL: run these in parallel
        raw = http(url)
        return bz2.decompress(raw) if url.split("?")[0].endswith(".bz2") else raw

    mismatch = 0
    for var, leads in files_by_var.items():
        ck = partial / f"{var}.npz" if partial is not None else None
        saved = load_partial(ck, ids, leads) if ck is not None else None
        if saved is not None:
            series[var] = saved
            log(f"    {var}: {len(leads)} leads, {len(saved)} members from the checkpoint of an earlier invocation")
            continue
        s = series.setdefault(var, {})
        jobs = [(lead, url) for lead, sources in sorted(leads.items()) for url in sources]
        # chunked: the network runs ahead of the (serial) GRIB decode, so an unbounded pool.map would hold every file in memory
        with ThreadPoolExecutor(max_workers=16) as pool:
            for i in range(0, len(jobs), 256):
                check_deadline(deadline)
                for lead, url, raw in pool.map(lambda j: (j[0], j[1], fetch(j[1])), jobs[i:i + 256]):
                    for keys, vals in grib_messages(raw):
                        member = member_of(url, keys)
                        n = keys.get("perturbationNumber")
                        if n not in (None, 0) and "/e/" in url and int(n) != member:
                            mismatch += 1
                        s.setdefault(member, {})[lead] = np.asarray(vals)[idx]
        log(f"    {var}: {len(leads)} leads, {len(s)} members ({time.time() - T0:.0f} s)")
        if ck is not None:
            save_partial(ck, ids, leads, s)
            if on_var:
                on_var()
    if mismatch:
        log(f"    note: {mismatch} messages whose GRIB perturbationNumber differs from the member folder (folder used)")

    rows = []
    lead_list = sorted({l for v in series.values() for m in v.values() for l in m})
    members = sorted({m for v in series.values() for m in v})
    # Missing is never zero, and a partial sum is never a total: every variable read must have every member at every
    # lead, or the run fails (main() trims the leads to those every variable has, so this only trips on a real gap).
    gaps = [f"{var} member {m}: {len(set(lead_list) - set(v.get(m, {})))} leads"
            for var, v in series.items() for m in members if set(v.get(m, {})) != set(lead_list)]
    if gaps:
        raise RuntimeError(f"incomplete fields, not archived: {'; '.join(gaps[:5])}{' …' if len(gaps) > 5 else ''}")
    snow_parts = cfg.get("snow_parts", SNOW_PARTS)
    accum = [("tot_prec", "precip")] if "tot_prec" in series else []
    if all(p in series for p in snow_parts):  # snow_we only as the sum of ALL its parts, never of some
        accum += [(p, "snow_we") for p in snow_parts]
    elif any(p in series for p in snow_parts):
        log(f"    note: snow_we not built: needs {', '.join(snow_parts)}, have {', '.join(p for p in snow_parts if p in series)}")
    t0 = run_time
    for member in members:
        def get(var, lead):
            return series.get(var, {}).get(member, {}).get(lead)
        # per-lead increments for accumulated vars, instantaneous values for others
        blocks: dict[datetime, dict] = {}
        prev = None
        for lead in lead_list:
            t = t0 + timedelta(hours=lead)
            if prev is not None:
                tp = t0 + timedelta(hours=prev)
                bstart = datetime(tp.year, tp.month, tp.day, (tp.hour // BLOCK_H) * BLOCK_H, tzinfo=timezone.utc)
                if t <= bstart + timedelta(hours=BLOCK_H):  # interval lies inside one block
                    b = blocks.setdefault(bstart, {"hours": 0, "precip": None, "snow_we": None, "t": [], "w": []})
                    b["hours"] += lead - prev
                    for var, key in accum:
                        a, c = get(var, lead), get(var, prev)
                        inc = np.maximum(a - c, 0.0)
                        b[key] = inc if b[key] is None else b[key] + inc
            ts = t0 + timedelta(hours=lead)
            bstart = datetime(ts.year, ts.month, ts.day, (ts.hour // BLOCK_H) * BLOCK_H, tzinfo=timezone.utc)
            if ts == bstart and lead > 0:  # an instant on a block edge belongs to the block it ends
                bstart -= timedelta(hours=BLOCK_H)
            b = blocks.setdefault(bstart, {"hours": 0, "precip": None, "snow_we": None, "t": [], "w": []})
            tv, uv, vv = get("t_2m", lead), get("u_10m", lead), get("v_10m", lead)
            if tv is not None:
                b["t"].append(tv - 273.15)
            if uv is not None and vv is not None:
                b["w"].append(np.hypot(uv, vv) * 3.6)
            prev = lead
        for bstart, b in sorted(blocks.items()):
            if b["hours"] != BLOCK_H:  # partial block (run start or end): skip, missing is not zero
                continue
            vals = [("precip", b["precip"], "mm"), ("snow_we", b["snow_we"], "mm")]
            if b["t"]:
                vals += [("temp_min", np.min(b["t"], axis=0), "C"), ("temp_max", np.max(b["t"], axis=0), "C")]
            if b["w"]:
                vals += [("wind_speed_max", np.max(b["w"], axis=0), "km/h")]
            for variable, arr, unit in vals:
                if arr is None:
                    continue
                for k, rid in enumerate(ids):
                    v = float(arr[k])
                    if not math.isfinite(v):
                        continue
                    ci = cells[rid][0]
                    rows.append({
                        "source": cfg["source"], "kind": "forecast", "resort_id": rid, "tier": "mid",
                        "elevation_m": int(round(float(hs[ci]))) if hs is not None else None,
                        "lat": round(float(lat_deg[ci]), 4), "lon": round(float(lon_deg[ci]), 4),
                        "station_id": None, "issued_at": t0.isoformat().replace("+00:00", "Z"),
                        "fetched_at": fetched_at, "valid_start": bstart.isoformat().replace("+00:00", "Z"),
                        "valid_end": (bstart + timedelta(hours=BLOCK_H)).isoformat().replace("+00:00", "Z"),
                        "period_label": None, "variable": variable, "value": round(v, 2), "value_text": None,
                        "unit": unit, "model": model, "member": member, "run_id": run_id,
                        "parser_version": PARSER_VERSION,
                    })
    return rows


# ---------------------------------------------------------------- profiles
def profile_leads(run_hour: int, max_lead: int) -> list[int]:
    """Leads that land on 00/06/12/18 UTC, up to max_lead."""
    return [l for l in range(0, max_lead + 1) if (run_hour + l) % BLOCK_H == 0]


def dwd_profile_files(model: str, rt: datetime, dvar: str, leads: set[int], members: int) -> dict[tuple[int, int], list[str]]:
    """(lead, hPa) → [URL per member] for pressure-level files of one variable and run.

    Layout (probe 2026-12-18): <model>/p/<VAR>/lvt1/100/lv1/<level in Pa>/r/<run>/e/<member>/s/PT<lll>H00M.grib2.
    lvt1/100 is GRIB level type 100 (isobaric); lvt1/150 (model levels) is not read."""
    base = f"{DWD}/{model}/p/{dvar.upper()}/lvt1/100/lv1/"
    out: dict[tuple[int, int], list[str]] = {}
    names = ls(base)
    if names is None:
        return out
    pa = [int(n[:-1]) for n in names if re.fullmatch(r"\d+/", n)]
    if any(p % 100 or not 10000 <= p <= 110000 for p in pa):
        raise RuntimeError(f"{base}: level folders {names[:14]} are not pressures in Pa — the layout changed again")
    wanted = sorted((p for p in pa if p // 100 in PROFILE_LEVELS), reverse=True)
    log(f"    {dvar} {base.split('/p/')[1]}: levels {sorted(p // 100 for p in pa)} hPa; wanted present: {[p // 100 for p in wanted]}")
    for p in wanted:
        run_base = f"{base}{p}/r/{rt:%Y-%m-%dT%H:00}/e/"
        files, seen = dwd_member_files(run_base, members)
        if not files:
            first = (ls(run_base) or [])[:3]
            sample = (ls(f"{run_base}{first[0]}s/") or [])[:3] if first else []
            log(f"      {p // 100} hPa: no complete lead (members seen {seen}; e/ → {first}; s/ → {sample})")
        for lead, urls in files.items():
            if lead in leads:
                out[(lead, p // 100)] = urls
    return out


def profile_missing(found: dict[str, set], leads: list[int], levels: tuple) -> list[str]:
    """found: variable → {(lead, level)} on the server. Every variable must have every (lead, level) of leads × levels;
    returns one line per variable that does not (empty = complete)."""
    out = []
    for var, have in found.items():
        miss = sorted({(l, lv) for l in leads for lv in levels} - have, key=lambda x: (x[0], x[1] or 0))
        if miss:
            lv_missing = sorted({lv for _, lv in miss if lv is not None and not any(k[1] == lv for k in have)}, reverse=True)
            out.append(f"{var}: {len(miss)} of {len(leads) * len(levels)} (lead, level)" +
                       (f", levels {lv_missing} hPa absent" if lv_missing else "") +
                       f", leads {sorted({l for l, _ in miss})[:8]}")
    return out


def ch_variables(collection: str, ref: datetime) -> list[str]:
    """Every forecast:variable the STAC offers for one run (one page at the
    6 h horizon is enough to see the names)."""
    body = {"collections": [collection], "forecast:reference_datetime": ref.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "forecast:horizon": "P0DT06H00M00S", "limit": 200}
    names, url, data = set(), STAC, json.dumps(body).encode()
    for _ in range(10):
        page = json.loads(http(url, data=data))
        for f in page.get("features", []):
            v = f.get("properties", {}).get("forecast:variable")
            if v:
                names.add(v)
        nxt = [l for l in page.get("links", []) if l.get("rel") == "next"]
        if not nxt:
            break
        url, data = nxt[0]["href"], json.dumps({**body, **(nxt[0].get("body") or {})}).encode()
    return sorted(names)


def profile_rows(model: str, cfg: dict, run_time: datetime, resorts: list[dict], fields: list[tuple],
                 consts: dict, fetched_at: str, run_id: str, deadline: float | None = None) -> list[dict]:
    """fields: (lead, url, variable_name, unit, transform, wanted_level or None).
    Each GRIB message is matched to the requested level (DWD files hold one
    level; a MeteoSwiss file is single-level). One instant row per member."""
    cells = nearest_cells(consts["clat"], consts["clon"], resorts, cfg["max_km"])
    if not cells:
        raise RuntimeError("no resort inside the model domain")
    idx = np.array([c[0] for c in cells.values()])
    ids = list(cells)
    hs = consts.get("hsurf")
    lat_deg = np.degrees(consts["clat"]) if np.nanmax(np.abs(consts["clat"])) <= math.pi + 0.01 else consts["clat"]
    lon_deg = np.degrees(consts["clon"]) if np.nanmax(np.abs(consts["clon"])) <= math.pi + 0.01 else consts["clon"]

    def fetch(f):
        url = f[1]
        raw = http(url)
        return f, (bz2.decompress(raw) if url.split("?")[0].endswith(".bz2") else raw)

    rows, mb = [], 0.0
    with ThreadPoolExecutor(max_workers=16) as pool:
        for i in range(0, len(fields), 256):
            check_deadline(deadline)
            for (lead, url, variable, unit, tf, level), raw in pool.map(fetch, fields[i:i + 256]):
                mb += len(raw) / 1e6
                t = run_time + timedelta(hours=lead)
                stamp = t.isoformat().replace("+00:00", "Z")
                for keys, vals in grib_messages(raw):
                    # isobaricInhPa gives the level in hPa; accept Pa too, in case a file is coded isobaricInPa
                    if level is not None and keys.get("level") not in (None, level, level * 100):
                        continue
                    member = member_of(url, keys)
                    arr = tf(np.asarray(vals, dtype=float)[idx])
                    for k, rid in enumerate(ids):
                        v = float(arr[k])
                        if not math.isfinite(v) or abs(v) > 1e19 or (variable in CH_NAMES and not -900 < v < 9000):
                            continue  # GRIB fill / "no such level" (−999, and 9999 = not defined): missing, not zero
                        ci = cells[rid][0]
                        rows.append({
                            "source": cfg["source"], "kind": "forecast", "resort_id": rid, "tier": "mid",
                            "elevation_m": int(round(float(hs[ci]))) if hs is not None else None,
                            "lat": round(float(lat_deg[ci]), 4), "lon": round(float(lon_deg[ci]), 4),
                            "station_id": None, "issued_at": run_time.isoformat().replace("+00:00", "Z"),
                            "fetched_at": fetched_at, "valid_start": stamp, "valid_end": stamp,
                            "period_label": "instant", "variable": variable, "value": round(v, 2), "value_text": None,
                            "unit": unit, "model": model, "member": member, "run_id": run_id,
                            "parser_version": PROFILE_PARSER_VERSION,
                        })
    log(f"    profile: {len(fields)} files, {mb:.0f} MB decompressed, {len(rows)} rows ({time.time() - T0:.0f} s)")
    return rows


def profile_bounds(variable: str):
    if variable.startswith("t_"):
        return (-90, 45)
    if variable.startswith("rh_"):
        return (0, 105)
    if variable.startswith("q_"):
        return (0, 40)
    if variable.startswith("z_"):
        lv = int(re.search(r"\d+", variable).group())
        return (-1000, 7000) if lv >= 500 else (6000, 10500)  # 300 hPa is ~9 km
    if variable in ("freezing_level", "snow_limit"):
        return (-500, 7000)
    return None


# A units or decoding mistake must fail loudly, not land in the archive as
# plausible-looking numbers. Bounds per 6-hour block.
PLAUSIBLE = {"precip": (0, 300), "snow_we": (0, 300), "temp_min": (-60, 45), "temp_max": (-60, 45),
             "wind_speed_max": (0, 400)}


def check_plausible(rows: list[dict]) -> None:
    by: dict[str, list[float]] = {}
    for r in rows:
        by.setdefault(r["variable"], []).append(r["value"])
    bad = []
    for var, vals in sorted(by.items()):
        lo, hi = min(vals), max(vals)
        if len(by) <= 12 or not re.search(r"_\d+hpa$", var) or var.endswith("_850hpa"):
            log(f"    {var}: min {lo:.2f}, max {hi:.2f}, mean {sum(vals) / len(vals):.2f} ({len(vals)} values)")
        b = PLAUSIBLE.get(var) or profile_bounds(var)
        if b and (lo < b[0] or hi > b[1]):
            bad.append(f"{var} outside {b} (min {lo:.2f}, max {hi:.2f})")
    if bad:
        raise RuntimeError("implausible values — not archived: " + "; ".join(bad))


def write_and_upload(work: Path, model: str, cfg: dict, run_time: datetime, rows: list[dict], run_id: str, dry: bool,
                     marker_key: str | None = None) -> None:
    month = run_time.strftime("%Y-%m")
    d = work / run_id
    (d / "rows").mkdir(parents=True, exist_ok=True)
    with gzip.open(d / "rows" / f"{cfg['source']}.ndjson.gz", "wt") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    subprocess.run([sys.executable, str(ROOT / "scripts/archive/to_parquet.py"), str(d / "rows"), str(d / "up/archive"), run_id, month], check=True)
    marker = d / "done.json"
    marker.write_text(json.dumps({"model": model, "run": run_time.isoformat(), "rows": len(rows), "run_id": run_id}))
    if dry:
        log(f"    dry run: {len(rows)} rows written locally, nothing uploaded")
        return
    b = os.environ["R2_BUCKET"]
    r = bucket_cmd("cp", str(d / "up"), f"s3://{b}/", "--recursive")
    if r.returncode:
        raise RuntimeError(f"upload failed: {r.stderr[-300:]}")
    r = bucket_cmd("cp", str(marker), f"s3://{b}/regional/done/{marker_key or model + '-' + f'{run_time:%Y%m%d%H}'}.json")
    if r.returncode:
        raise RuntimeError(f"marker upload failed: {r.stderr[-300:]}")


def target_runs(cfg: dict, now: datetime, lo_h: float, hi_h: float) -> list[datetime]:
    """The model's run times aged lo_h <= age < hi_h hours (windows that meet do not overlap or leave a gap)."""
    out = []
    for back in range(0, int(hi_h // 24) + 2):
        day = (now - timedelta(days=back)).date()
        for h in cfg["runs"]:
            rt = datetime(day.year, day.month, day.day, h, tzinfo=timezone.utc)
            if timedelta(hours=lo_h) <= now - rt < timedelta(hours=hi_h):
                out.append(rt)
    return out


def lost_runs(models: dict, done: set[str], reported: set[str], now: datetime) -> list[str]:
    """Keys of runs never archived, older than the WINDOW_H the server keeps them, issued from LOST_TRACKING_FROM on,
    and not yet reported (no regional/lost/ marker). Whichever invocation first sees one reports it: a missed
    invocation can delay the report, never drop it. A surface run lost implies its profile; a profile alone can be lost."""
    out = []
    for model, cfg in models.items():
        for rt in sorted(target_runs(cfg, now, WINDOW_H, LOST_LOOKBACK_H)):
            if rt < LOST_TRACKING_FROM:
                continue
            surf, prof = f"{model}-{rt:%Y%m%d%H}", f"{model}+profile-{rt:%Y%m%d%H}"
            key = surf if surf not in done else prof if prof not in done else None
            if key and key not in reported:
                out.append(key)
    return out


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 2
    work = Path(args[0])
    dry = "--dry-run" in args
    only = set(args[args.index("--only") + 1].split(",")) if "--only" in args else None
    if only and not only <= set(MODELS):
        raise SystemExit(f"--only: unknown model(s) {sorted(only - set(MODELS))}; known: {', '.join(MODELS)}")
    recheck = "--recheck" in args
    if recheck and not dry:
        raise SystemExit("--recheck re-reads archived runs and is only allowed with --dry-run")
    started = time.time()
    deadline = started + HARD_STOP_S
    resorts = [r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"] if r.get("latlon") or r.get("nws")]
    for r in resorts:
        r["latlon"] = r.get("latlon") or r.get("nws")
    done = done_markers()
    now = datetime.now(timezone.utc)
    fetched_at = now.isoformat().replace("+00:00", "Z")
    gh = os.environ.get("GITHUB_RUN_ID", "local")
    failures, collected, waiting, warnings = [], [], [], []
    ck_failed_before = done_markers("partial-failed")
    models = {m: c for m, c in MODELS.items() if not only or m in only}
    lost_done = set(done)  # LOST is judged on the real markers
    if recheck:
        for model, cfg in models.items():
            archived = sorted(rt for rt in target_runs(cfg, now, 1, WINDOW_H) if f"{model}-{rt:%Y%m%d%H}" in done)
            if archived:
                rt = archived[-1]
                done -= {f"{model}-{rt:%Y%m%d%H}", f"{model}+profile-{rt:%Y%m%d%H}"}
                log(f"  recheck: re-reading {model} {rt:%Y-%m-%d %H}z (dry run, ignoring its done markers)")

    # Every target run still on the servers, OLDEST first across all models: the run closest to deletion goes first,
    # so a slow server never starves an older run behind newer ones.
    cands = sorted(((rt, model) for model, cfg in models.items() for rt in target_runs(cfg, now, 1, WINDOW_H)),
                   key=lambda x: (x[0], list(models).index(x[1])))
    for rt, model in cands:
        cfg = models[model]
        key = f"{model}-{rt:%Y%m%d%H}"
        if key in done:
            continue
        if time.time() - started > TIME_LIMIT_S:
            waiting.append(f"{key}: time limit, next invocation")
            continue
        try:
            expected = cfg["leads"](rt.hour)
            files_by_var, missing = {}, []
            NOTES.clear()
            if cfg["kind"] == "dwd":
                for var, (dvar, _, _) in VARS.items():
                    if var not in cfg.get("vars", VARS):
                        continue
                    leads = {l: u for l, u in dwd_files(model, rt, dvar, cfg["members"]).items()}
                    if leads:
                        files_by_var[var] = leads
                    else:
                        missing.append(var)
                consts = dwd_constants(model, rt) if files_by_var else {}
            else:
                for var, (_, cvar, _) in VARS.items():
                    if var not in cfg.get("vars", VARS):
                        continue
                    pert = ch_items(cfg["collection"], rt, cvar, True)
                    ctrl = ch_items(cfg["collection"], rt, cvar, False)
                    leads = {l: [u for u in (ctrl.get(l), pert.get(l)) if u] for l in set(pert) | set(ctrl)}
                    if leads:
                        files_by_var[var] = leads
                    else:
                        missing.append(var)
                consts = ch_constants(cfg["collection"]) if files_by_var else {}
            if "tot_prec" not in files_by_var:
                if now - rt < timedelta(hours=8):
                    waiting.append(f"{key}: not published yet")
                else:
                    failures.append(f"{key}: precipitation not found on the server ({'; '.join(NOTES[:3]) or 'no complete lead for every member'})")
                continue
            # Every variable the model is configured for, at every expected lead (2026-12-18: only tot_prec was checked,
            # so a lead missing from snow_gsp / snow_con gave a lower snow_we, and no snow_con gave snow_gsp alone).
            short = {v: sorted(set(expected) - set(files_by_var.get(v, {}))) for v in cfg.get("vars", VARS)}
            short = {v: l for v, l in short.items() if l}
            if short:
                if now - rt < timedelta(hours=8):
                    waiting.append(f"{key}: still publishing ({', '.join(f'{v} {len(l)} leads' for v, l in short.items())} to come)")
                    continue
                failures.append(f"{key}: incomplete after 8 h — missing " +
                                "; ".join(f"{v}: {'all' if v in missing else l[:10]}" for v, l in short.items()) +
                                (f" ({'; '.join(NOTES[:2])})" if NOTES else ""))
                continue
            # Leads past the expected ones are kept while EVERY variable has them, cut at the first that one lacks.
            common = set.intersection(*(set(f) for f in files_by_var.values()))
            keep = []
            for lead in sorted(set().union(*(set(f) for f in files_by_var.values()))):
                if lead not in common:
                    break
                keep.append(lead)
            files_by_var = {v: {l: f[l] for l in keep} for v, f in files_by_var.items()}
            run_id = f"{rt:%Y-%m-%dT%H%M}Z-{model}-{gh}"
            partial = work / "partial" / key
            if not dry and not bucket_partial("get", key, partial):
                warnings.append(f"{key}: could not read its checkpoints from the bucket (variables are re-read)")
            put_failed: list[bool] = []

            def put(key=key, partial=partial, put_failed=put_failed):
                if not bucket_partial("put", key, partial):
                    put_failed.append(True)
            try:
                rows = collect_run(model, cfg, rt, resorts, files_by_var, consts, fetched_at, run_id, partial=partial,
                                   deadline=deadline, on_var=None if dry else put)
            finally:
                kind, msg = checkpoint_verdict(key, bool(put_failed), key in ck_failed_before)
                if kind == "failure":
                    failures.append(msg)
                elif kind == "warning":
                    warnings.append(msg)
                    if not put_marker("partial-failed", key, {"at": fetched_at, "run": gh}):
                        failures.append(f"{key}: checkpoint upload failed and the bucket refused the note of it")
                elif kind == "cleared" and not dry:
                    drop_marker("partial-failed", key)
            if not rows:
                raise RuntimeError("no rows built")
            check_plausible(rows)
            write_and_upload(work, model, cfg, rt, rows, run_id, dry)
            if not dry:
                bucket_partial("drop", key, partial)
            collected.append(f"{key}: {len(rows)} rows")
            log(f"  ✓ {key}: {len(rows)} rows ({time.time() - started:.0f} s elapsed)")
        except OutOfTime:
            n = len(list((work / "partial" / key).glob("*.npz")))
            waiting.append(f"{key}: carried over at the time limit ({n} variable(s) checkpointed; resumes next invocation)")
            log(f"  … {key}: carried over at the time limit ({n} variable(s) checkpointed)")
        except Exception as e:
            failures.append(f"{key}: {e}")
            log(f"  ✗ {key}: {e}")

    # ---- second pass: upper-air profiles, with whatever time is left
    done_now = done | {c.split(":")[0] for c in collected}
    for rt, model in cands:
        cfg = models[model]
        key = f"{model}+profile-{rt:%Y%m%d%H}"
        if key in done or f"{model}-{rt:%Y%m%d%H}" not in done_now:
            continue  # profiles only for runs whose surface pass is archived (so the run is complete)
        # A profile pass takes ~3–10 min, so stop starting them 12 min before the soft limit; HARD_STOP_S ends one
        # that runs long (nothing is lost: it is retried next invocation while the files are up).
        if time.time() - started > TIME_LIMIT_S - 12 * 60:
            waiting.append(f"{key}: time limit, next invocation")
            continue
        try:
            NOTES.clear()
            leads = profile_leads(rt.hour, cfg["profile_max_lead"])
            fields, found = [], {}
            if cfg["kind"] == "dwd":
                for pvar in PROFILE_VARS[model]:
                    dvar, prefix, unit, tf = DWD_PROFILE[pvar]
                    files = dwd_profile_files(model, rt, dvar, set(leads), cfg["members"])
                    found[dvar] = set(files)
                    fields += [(l, u, f"{prefix}_{lv}hpa", unit, tf, lv) for (l, lv), urls in sorted(files.items()) for u in urls]
                short = profile_missing(found, leads, PROFILE_EXPECTED_LEVELS[model])
                consts = dwd_constants(model, rt) if not short else {}
            else:
                offered = ch_variables(cfg["collection"], rt)
                log(f"  {key}: STAC variables offered: {', '.join(offered) or 'none'}")
                for cvar, (name, unit) in CH_PROFILE.items():
                    for pert in (False, True):
                        items = ch_items(cfg["collection"], rt, cvar, pert) if cvar in offered else {}
                        found[f"{cvar} {'perturbed' if pert else 'ctrl'}"] = {(l, None) for l in items}
                        fields += [(l, u, name, unit, lambda a: a, None) for l, u in items.items() if l in leads]
                short = profile_missing(found, leads, (None,))
                consts = ch_constants(cfg["collection"]) if not short else {}
            if short:  # never archive a partial profile under a done marker
                why = "missing on the server: " + "; ".join(short) + (f" ({'; '.join(NOTES[:2])})" if NOTES else "")
                if now - rt < timedelta(hours=8):
                    waiting.append(f"{key}: still publishing ({why})")
                else:
                    failures.append(f"{key}: {why}")
                continue
            run_id = f"{rt:%Y-%m-%dT%H%M}Z-{model}-prof-{gh}"
            rows = profile_rows(model, cfg, rt, resorts, fields, consts, fetched_at, run_id, deadline=deadline)
            if not rows:
                raise RuntimeError("no profile rows built")
            check_plausible(rows)
            write_and_upload(work, model, cfg, rt, rows, run_id, dry, marker_key=key)
            collected.append(f"{key}: {len(rows)} rows")
            log(f"  ✓ {key}: {len(rows)} rows ({time.time() - started:.0f} s elapsed)")
        except OutOfTime:
            waiting.append(f"{key}: carried over at the time limit (retried next invocation)")
            log(f"  … {key}: carried over at the time limit")
        except Exception as e:
            failures.append(f"{key}: {e}")
            log(f"  ✗ {key}: {e}")

    reported = done_markers("lost")
    for k in lost_runs(models, lost_done, reported, now):
        failures.append(f"{k}: LOST — never archived, and now older than the {WINDOW_H} h the server keeps it")
        if not dry and not put_marker("lost", k, {"reported_at": fetched_at, "run": gh}):
            failures.append(f"{k}: LOST marker not written — it will be reported again next invocation")

    lines = ["regional ensembles:"] + [f"  ✓ {c}" for c in collected] + [f"  … {w}" for w in waiting] + [f"  ✗ {f}" for f in failures]
    if not (collected or waiting or failures):
        lines.append("  nothing to do (every run on the server is already archived)")
    lines += ["", "deliberately NOT collected (regional_eps.py NOT_COLLECTED):"]
    lines += [f"  - {k}: {why} (since {since})" for k, (why, since) in NOT_COLLECTED.items()]
    lines += [f"  - DWD profiles of runs issued 2026-12-04 to {LOST_TRACKING_FROM - timedelta(hours=1):%Y-%m-%d}: known gap "
              "(pressure-level path misread; aged off the server before the fix)"]
    if warnings:
        lines += ["", "warnings:"] + [f"  ! {w}" for w in warnings]
    report = "\n".join(lines)
    log("\n" + report)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### Regional ensembles\n\n```\n{report}\n```\n")
    # For the workflow's failure issue: one line per failure, so it can tell a new failure from a repeat.
    work.mkdir(parents=True, exist_ok=True)
    (work / "failures.txt").write_text("".join(f"{f}\n" for f in failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
