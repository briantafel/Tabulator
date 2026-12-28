"""Build the inputs of score_pairs.py for the two past winters of test ewg-1: readings.csv, lines.csv, guard.csv, climo.csv.

    python3 scripts/elevwater/extract.py --lists scripts/elevwater/lists.json --stations DIR/stations.json
        --store s3://<bucket> --out DATA [--work DIR] [--time-budget-min N]

--lists     the frozen lists (freeze_lists.py);  --stations  pull_metadata.py's AWDB list (each station's UTC offset)
--boards    pull_metadata.py's board list (default: boards.json beside --stations). The lists are rebuilt from the two saved
            station lists first; any difference in pairs, guard or boards stops the run.
--store     the archive bucket, or a folder with the same keys. It is read first; only what is missing is asked of a source.

Saved as it goes under elevwater/ewg-1/ so that no pull is repeated: the western NBM APCP and ASNOW cut-outs (one file per
12Z cycle), cell heights, AWDB station-winters, board months, and the finished CSVs. A stopped run resumes.
It prints counts only, never a reading, a ratio or a score.

Missing is never zero: a missing NBM block means no line row and no guard row (never ok = 0); a missing reading is an empty
cell. A failed source stops the run and names it. No paid source is read. Forward winter (2026-27) is not built here.

Choices the rules do not spell out (each is printed in _done.json under "choices"):
  * NBM water at a pair's midpoint (the day's weight) = the nearest NBM cell.
  * A SNOTEL station-winter is taken from the archive only if PREC, WTEQ and TMAX cover every day; else all of it from AWDB.
  * climo.csv = summed daily gains on the days both gauges have, 2014-15 to 2023-24.
  * A board report counts only if read 05:00-10:59 local; its day is the day before. The board's blend water, temperature,
    snow and snow line are for 07:00 to 07:00 local; every hour of it uses the series of the same lead (previous_dayL).
  * rho_live is the map's ratio at the station, without the map's blur (it cannot be reproduced at one point).
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from itertools import combinations
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
for p in (HERE, HERE.parent / "issued", HERE.parent / "maps", HERE.parent / "archive", HERE.parent / "blend"):
    sys.path.insert(0, str(p))

import anchor  # noqa: E402
import core  # noqa: E402
import freeze_lists as F  # noqa: E402
from r2 import Store  # noqa: E402
from score_pairs import qc_gain  # noqa: E402

RULES = core.RULES
PREFIX = "elevwater/ewg-1/"
AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
MODELS = ("ecmwf_ifs025", "gfs_seamless", "gem_seamless")
LEADS = RULES["leads"]["near"] + RULES["leads"]["far"]
WINTERS = {k: (date.fromisoformat(w["from"]), date.fromisoformat(w["to"]), w["nbm"], w["role"])
           for k, w in RULES["winters"].items() if w["role"] != "forward"}
CLIMO_YEARS = tuple(range(2014, 2024))
ELEMENTS = ("PREC", "WTEQ", "TMAX")
MAX_EMPTY_SHARE = 0.05                           # of station-winters wanted: above this, an all-empty NRCS answer is a fault
CUT_BOX = (-125.0, 31.0, -102.0, 49.5)          # W, S, E, N: the ten western states' mountains
BLOCK_ENDS = tuple(range(24, 121, 6))           # 06Z days at leads 1-4 end 24..114, the boards' 12Z days 30..120
SCALE = {"apcp": 100.0, "asnow": 10000.0}       # stored as uint16: 0.01 mm, 0.1 mm of snow depth
NODATA = 65535
COLD_BELOW_C = -1.0                             # guard storm type: daily mean at mid (prereg section 5)
NEAR_KM = 25.0                                  # cells around a point whose terrain height is needed
MAP_RADIUS_KM, MAP_C_IN, MAP_RHO_MAX = 10.0, anchor.RHO_C_IN, anchor.RHO_MAX      # the live map's own constants
FT, IN_PER_M = 3.28084, 39.3701


class Failed(SystemExit):
    pass


def log(*a):
    print(*a, flush=True)


def days(a: date, b: date):
    return [a + timedelta(days=i) for i in range((b - a).days + 1)]


def put(store: Store, key: str, data: bytes, have: set[str]):
    with tempfile.TemporaryDirectory() as d:
        (p := Path(d) / "f").write_bytes(data)
        store.put_new(key, p)
    have.add(key)


def read(store: Store, key: str, work: Path) -> bytes:
    return store.get(key, work / "get" / key.replace("/", "_")).read_bytes()


# ------------------------------------------------------------------ NBM cut-outs
def cycle_key(c: datetime) -> str:
    return f"{PREFIX}nbm/{c:%Y%m%d%H}.npz"


def cycles_for(winters) -> list[datetime]:
    """Every 12Z cycle that gives lead 1-4 of some day of a winter."""
    out = {datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=L) for a, b, *_ in winters.values() for d in days(a, b) for L in LEADS}
    return sorted(out)


def pack_cut(fields: dict[tuple[str, int], np.ndarray]) -> bytes:
    """{(var, block end h): values in mm (apcp) or m (asnow), NaN = missing} -> compressed file."""
    arrays = {}
    for (var, end), v in fields.items():
        q = np.where(np.isfinite(v), np.round(np.nan_to_num(v) * SCALE[var]), NODATA)
        if ((q != NODATA) & ((q < 0) | (q >= NODATA))).any():
            raise Failed(f"NBM {var} f{end:03d}: a value outside what the cut-out can hold")
        arrays[f"{var}_{end}"] = q.astype("uint16")
    b = io.BytesIO()
    np.savez_compressed(b, **arrays)
    return b.getvalue()


def unpack_cut(raw: bytes, cells: np.ndarray) -> dict[tuple[str, int], np.ndarray]:
    with np.load(io.BytesIO(raw), allow_pickle=False) as z:
        out = {}
        for k in z.files:
            var, end = k.rsplit("_", 1)
            v = z[k][cells]
            out[var, int(end)] = np.where(v == NODATA, np.nan, v / SCALE[var])
    return out


def fetch_cycle(cycle: datetime, grid: dict | None):
    """NOAA's 6 h APCP and ASNOW ending at each BLOCK_ENDS lead. A 404 (file or message) is a gap: the block is left out.
    Returns (fields cut to the western box, grid). Any other failure stops the run."""
    import urllib.error

    import eccodes
    import nbm
    from regional_eps import natural_order

    def get(end):
        key = f"blend.{cycle:%Y%m%d}/{cycle:%H}/core/blend.t{cycle:%H}z.core.f{end:03d}.co.grib2"
        out = {}
        try:
            idx = nbm.parse_idx(nbm.http(f"{nbm.BUCKET_URL}/{key}.idx").decode())
            for var, name in (("apcp", "APCP"), ("asnow", "ASNOW")):
                rng = nbm.pick(idx, name, "surface", f"{end - 6}-{end} hour acc fcst")
                if rng:
                    out[var] = nbm.http(f"{nbm.BUCKET_URL}/{key}", headers={"Range": f"bytes={rng[0]}-{rng[1] if rng[1] is not None else ''}"})
            seen.append(end)
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise Failed(f"NOAA NBM bucket: HTTP {e.code} for {key}; stopping")
        return end, out

    seen = []                   # leads whose inventory was there

    with ThreadPoolExecutor(max_workers=8) as pool:
        raws = dict(pool.map(get, BLOCK_ENDS))
    for var in ("apcp", "asnow"):
        if seen and not any(var in got for got in raws.values()):
            raise Failed(f"NOAA NBM {cycle:%Y-%m-%d %HZ}: inventories are there but none lists the 6 h {var.upper()}; the format may "
                         "have changed. Nothing saved for this cycle")
    fields = {}
    for end, got in raws.items():
        for var, raw in got.items():
            gid = eccodes.codes_new_from_message(raw)
            try:
                v = np.asarray(natural_order(gid, eccodes.codes_get_values(gid)), dtype="float64")
                v[v == eccodes.codes_get(gid, "missingValue")] = np.nan
                if grid is None:
                    lat = np.asarray(eccodes.codes_get_array(gid, "latitudes"))
                    lon = np.asarray(eccodes.codes_get_array(gid, "longitudes"))
                    lon = np.where(lon > 180, lon - 360, lon)
                    W, S, E, N = CUT_BOX
                    idx = np.where((lat > S) & (lat < N) & (lon > W) & (lon < E))[0]
                    grid = {"lat": lat[idx], "lon": lon[idx], "idx": idx, "n_full": np.array(lat.size)}
            finally:
                eccodes.codes_release(gid)
            if v.size != int(grid["n_full"]):
                raise Failed(f"NBM {cycle:%Y-%m-%d %HZ}: the grid has {v.size} points, not {int(grid['n_full'])}")
            v = v[grid["idx"]]
            hi = 400 if var == "apcp" else 4.0
            if np.nanmin(v) < 0 or np.nanmax(v) > hi:
                raise Failed(f"NBM {cycle:%Y-%m-%d %HZ} f{end:03d} {var}: implausible values {np.nanmin(v)}..{np.nanmax(v)}")
            fields[var, end] = v
    return fields, grid


def ensure_nbm(store, have, work, cycles, budget_s=None, fetch=fetch_cycle) -> dict:
    """Every wanted cycle's cut-out is in the store, saved one by one. -> the grid."""
    gk = f"{PREFIX}nbm/grid.npz"
    grid = dict(np.load(io.BytesIO(read(store, gk, work)))) if gk in have else None
    todo = [c for c in cycles if cycle_key(c) not in have]
    log(f"NBM: {len(cycles) - len(todo)} of {len(cycles)} cycles already saved (kept, not pulled again); {len(todo)} to fetch")
    start, gaps = time.time(), 0
    for n, c in enumerate(todo, 1):
        if budget_s and time.time() - start > budget_s:
            raise Failed(f"INCOMPLETE: time budget reached with {len(todo) - n + 1} cycles left; run again, saved cycles are kept")
        fields, grid = fetch(c, grid)
        if gk not in have and grid is not None:
            b = io.BytesIO()
            np.savez_compressed(b, **grid)
            put(store, gk, b.getvalue(), have)
        gaps += len(fields) < 2 * len(BLOCK_ENDS)
        put(store, cycle_key(c), pack_cut(fields), have)          # a cycle NOAA lacks is saved empty: a recorded gap
        if n % 20 == 0 or n == len(todo):
            log(f"NBM: {n}/{len(todo)} fetched, {gaps} with a missing block, {time.time() - start:.0f} s")
    if grid is None:
        raise Failed("NOAA NBM bucket: not one block of any wanted cycle was there")
    return grid


# ------------------------------------------------------------------ cells and points
def dist_km(lat, lon, pt):
    r = math.pi / 180
    x = np.sin((lat - pt[0]) * r / 2)
    y = np.sin((lon - pt[1]) * r / 2)
    return 12742 * np.arcsin(np.sqrt(x * x + np.cos(lat * r) * math.cos(pt[0] * r) * y * y))


def dem_cell_heights(lat, lon, need: np.ndarray) -> np.ndarray:
    """Mean terrain (m) of the NBM cells `need`: Copernicus 30 m, read at about 90 m, each pixel to its nearest cell."""
    import rasterio
    from rasterio.enums import Resampling
    from scipy.spatial import cKDTree
    k = math.cos(math.radians(40.0)) * 111.32
    tree = cKDTree(np.column_stack([lon * k, lat * 111.32]))
    tiles = sorted({(math.floor(lat[i] + dy), math.floor(lon[i] + dx)) for i in need for dy in (-.03, .03) for dx in (-.04, .04)})
    total, count = np.zeros(len(lat)), np.zeros(len(lat))
    for n, (la, lo) in enumerate(tiles, 1):
        name = f"Copernicus_DSM_COG_10_N{la:02d}_00_W{-lo:03d}_00_DEM"
        with rasterio.open(f"/vsicurl/https://copernicus-dem-30m.s3.amazonaws.com/{name}/{name}.tif") as src:
            z = src.read(1, out_shape=(1200, 1200), resampling=Resampling.average).astype("float64")
            b = src.bounds
        y = b.top - (np.arange(1200) + 0.5) * (b.top - b.bottom) / 1200
        x = b.left + (np.arange(1200) + 0.5) * (b.right - b.left) / 1200
        X, Y = np.meshgrid(x, y)
        _, owner = tree.query(np.column_stack([X.ravel() * k, Y.ravel() * 111.32]), workers=-1)
        ok = np.isfinite(z.ravel()) & (z.ravel() > -500)
        total += np.bincount(owner[ok], weights=z.ravel()[ok], minlength=len(lat))
        count += np.bincount(owner[ok], minlength=len(lat))
        log(f"terrain: tile {n}/{len(tiles)}")
    if (count[need] < 50).any():
        raise Failed(f"Copernicus terrain: {int((count[need] < 50).sum())} needed NBM cells have fewer than 50 terrain pixels")
    return total[need] / count[need]


def ensure_heights(store, have, work, grid, points, dem=dem_cell_heights) -> np.ndarray:
    """Cell heights (m) over the cut-out; NaN where no point needs them."""
    need = np.unique(np.concatenate([np.where(dist_km(grid["lat"], grid["lon"], p) <= NEAR_KM)[0] for p in points]))
    z = np.full(len(grid["lat"]), np.nan)
    keys = sorted(k for k in have if k.startswith(PREFIX + "cells/"))
    for k in keys:
        with np.load(io.BytesIO(read(store, k, work))) as f:
            z[f["cells"]] = f["z_m"]
    miss = need[~np.isfinite(z[need])]
    if not len(miss):
        log(f"terrain: {len(need)} cell heights already saved; the elevation source was not asked")
        return z
    z[miss] = dem(grid["lat"], grid["lon"], miss)
    b = io.BytesIO()
    np.savez_compressed(b, cells=miss, z_m=z[miss])
    put(store, f"{PREFIX}cells/{hashlib.sha256(miss.tobytes()).hexdigest()[:16]}.npz", b.getvalue(), have)
    log(f"terrain: {len(miss)} cell heights worked out and saved")
    return z


class Point:
    """A place on the NBM grid: the cells around it (indices into the loaded subset), its nearest cell and its triangle."""

    def __init__(self, lat, lon, cell_lat, cell_lon):
        d = dist_km(cell_lat, cell_lon, (lat, lon))
        self.near = np.where(d <= NEAR_KM)[0]
        self.dist = d[self.near]
        if not len(self.near) or self.dist.min() > 3.0:
            raise Failed(f"a point at {lat:.3f},{lon:.3f} has no NBM cell within 3 km: outside the cut-out")
        self.nearest = int(self.near[np.argmin(self.dist)])
        self.fit = self.near[self.dist <= RULES["arithmetic"]["radius_km"]]
        self.fit_dist = self.dist[self.dist <= RULES["arithmetic"]["radius_km"]]
        self.tri, self.bary = triangle(lat, lon, cell_lat, cell_lon, self.near[np.argsort(self.dist)][:9])
        self.tri_nb = []
        for c in self.tri:
            dc = dist_km(cell_lat[self.near], cell_lon[self.near], (cell_lat[c], cell_lon[c]))
            self.tri_nb.append((self.near[dc <= MAP_RADIUS_KM], dc[dc <= MAP_RADIUS_KM]))


def triangle(lat, lon, cell_lat, cell_lon, cand):
    """The smallest triangle of nearby cells holding the point, and its barycentric weights (linear interpolation, as the
    map's triangulation does on this near-square grid)."""
    k = math.cos(math.radians(lat))
    xy = {int(c): np.array([(cell_lon[c] - lon) * k * 111.32, (cell_lat[c] - lat) * 111.32]) for c in cand}
    best = None
    for tri in combinations(xy, 3):
        a, b, c = (xy[i] for i in tri)
        det = (b - a)[0] * (c - a)[1] - (b - a)[1] * (c - a)[0]
        if abs(det) < 1e-6:
            continue
        w1 = ((-a)[0] * (c - a)[1] - (-a)[1] * (c - a)[0]) / det
        w2 = ((b - a)[0] * (-a)[1] - (b - a)[1] * (-a)[0]) / det
        w = np.array([1 - w1 - w2, w1, w2])
        if w.min() < -1e-9:
            continue
        size = max(np.linalg.norm(a - b), np.linalg.norm(b - c), np.linalg.norm(a - c))
        if best is None or size < best[0]:
            best = (size, np.array(tri), w)
    if best is None:
        raise Failed(f"a point at {lat:.3f},{lon:.3f} is not inside any triangle of NBM cells")
    return best[1], best[2]


def day_sum(fields, var, ends):
    """The day's total over its four blocks, or None if any block is missing from the cycle."""
    if any((var, e) not in fields for e in ends):
        return None
    return sum(fields[var, e] for e in ends)


def ends_06z(lead):
    return tuple(24 * lead + h for h in (0, 6, 12, 18))


def ends_12z(lead):
    return tuple(24 * lead + h for h in (6, 12, 18, 24))


def line_at(pt: Point, water, z_m, mid_m):
    return core.fit_line(z_m[pt.fit], water[pt.fit], pt.fit_dist, mid_m)


def map_downscale(pt: Point, snow_in, z_m):
    """(field value, gradient in/kft, cell height kft) at a point: scripts/maps/sketch.downscale_parts, worked at one place."""
    base, grad, zbar = 0.0, 0.0, 0.0
    for c, w, (nb, d) in zip(pt.tri, pt.bary, pt.tri_nb):
        use = snow_in[nb] >= 0.5
        g = 0.0
        if use.sum() >= 8:
            x, y = z_m[nb][use] * FT / 1000, snow_in[nb][use]
            wt = np.exp(-d[use] ** 2 / (2 * (MAP_RADIUS_KM / 2) ** 2))
            xm, ym = np.average(x, weights=wt), np.average(y, weights=wt)
            var = np.average((x - xm) ** 2, weights=wt)
            if var >= 0.05:
                g = max(0.0, np.average((x - xm) * (y - ym), weights=wt) / var)
        base += w * snow_in[c]
        grad += w * g
        zbar += w * z_m[c] * FT / 1000
    return float(base), float(grad), float(zbar)


def rho_live(station: Point, resort: Point, h_m, snow_m, z_m):
    """Today's map ratio at the station: (NBM snow there + 0.5 in) / (NBM's line at the resort point for that height + 0.5 in)."""
    v = snow_m * IN_PER_M
    if not (np.isfinite(v[station.near]).all() and np.isfinite(v[resort.near]).all()):
        return None
    h = h_m * FT / 1000
    base, grad, zbar = map_downscale(station, v, z_m)
    n_here = max(0.0, base + grad * (h - zbar))
    base, grad, zbar = map_downscale(resort, v, z_m)
    line = max(0.0, base + grad * (h - zbar))
    return float(np.clip((n_here + MAP_C_IN) / (line + MAP_C_IN), 0.0, MAP_RHO_MAX))


def rho_fix(line, station: Point, h_m, water, z_m):
    base = float(np.dot(station.bary, water[station.tri]))
    if not math.isfinite(base):
        return None
    return float(core.water_pattern(line, base, float(np.dot(station.bary, z_m[station.tri])), h_m))


# ------------------------------------------------------------------ SNOTEL readings
def winter_span(year: int):
    return date(year, 11, 1), date(year + 1, 4, 30)


def archive_query(store: Store, source: str, months, where: str, cols: str):
    """Rows of archive/source=<source> for these months, newest fetch first. [] when the archive has no such file."""
    from nbm_snowline import connect
    if store.bucket is None:
        con, base, _ = connect(str(store.root / "archive"))
    else:
        if store.bucket != os.environ.get("R2_BUCKET"):
            raise Failed("--store and R2_BUCKET name different buckets")
        con, base, _ = connect(None)
    files = []
    for m in months:
        files += [r[0] for r in con.execute("SELECT file FROM glob(?)", [f"{base}/source={source}/month={m}/*.parquet"]).fetchall()]
    if not files:
        return []
    lst = "[" + ", ".join("'" + f.replace("'", "") + "'" for f in files) + "]"
    return con.execute(f"SELECT {cols} FROM read_parquet({lst}, union_by_name = true) WHERE {where} ORDER BY fetched_at").fetchall()


def months_of(a: date, b: date):
    return sorted({f"{d:%Y-%m}" for d in days(a, b)})


def quoted(ids):
    return "(" + ", ".join("'" + i.replace("'", "") + "'" for i in ids) + ")"


def awdb_get(url: str):
    import nbm
    return json.loads(nbm.http(url, timeout=120).decode())


def parse_awdb(reply, ids) -> dict[str, dict[str, dict[str, float]]]:
    """AWDB daily reply -> {station: {element: {date: mm or C}}}. An unknown unit stops the run."""
    if not isinstance(reply, list):
        raise Failed(f"NRCS AWDB: unexpected reply {str(reply)[:160]}")
    out = {}
    for st in reply:
        if st.get("stationTriplet") not in ids:
            continue
        got = out.setdefault(st["stationTriplet"], {e: {} for e in ELEMENTS})
        for el in st.get("data") or []:
            se = el.get("stationElement") or {}
            code, unit = se.get("elementCode"), str(se.get("storedUnitCode") or se.get("unitCode") or "").lower()
            if code not in ELEMENTS:
                continue
            for v in el.get("values") or []:
                x = v.get("value")
                if not isinstance(x, (int, float)) or not math.isfinite(x):
                    continue
                if code == "TMAX":
                    if unit not in ("degf", "degc"):
                        raise Failed(f"NRCS AWDB: TMAX in unit {unit!r}")
                    x = (x - 32) * 5 / 9 if unit == "degf" else x
                else:
                    if unit not in ("in", "mm"):
                        raise Failed(f"NRCS AWDB: {code} in unit {unit!r}")
                    x = x * 25.4 if unit == "in" else x
                got[code][str(v["date"])[:10]] = round(x, 3)
    return out


def snotel_readings(store, have, work, want: dict[int, set[str]], offsets: dict[str, float], get=awdb_get, unanswered=None):
    """want = {winter start year: stations}. -> {(station, year): {element: {date: value}}}. Archive first, then saved
    AWDB station-winters, then NRCS."""
    VAR = {"precip_accum": "PREC", "swe": "WTEQ", "temp_max": "TMAX"}
    out, missing = {}, defaultdict(list)
    for year, ids in sorted(want.items()):
        a, b = winter_span(year)
        need_days = [d.isoformat() for d in days(a, b + timedelta(days=1))]
        arch = defaultdict(lambda: {e: {} for e in ELEMENTS})
        for sid, t, var, value in archive_query(
                store, "snotel", months_of(a, b + timedelta(days=1)),
                f"period_label = 'daily' AND value IS NOT NULL AND variable IN {quoted(VAR)} AND station_id IN {quoted(ids)}",
                "station_id, CAST(floor(epoch(valid_start)) AS BIGINT), variable, value"):
            if sid not in offsets:
                raise Failed(f"{sid}: no dataTimeZone in the station list")
            d = datetime.fromtimestamp(t + offsets[sid] * 3600, timezone.utc).date().isoformat()
            arch[sid][VAR[var]][d] = value
        elements = ELEMENTS if year >= 2024 else ("PREC",)
        for sid in sorted(ids):
            key = f"{PREFIX}awdb/{year}/{sid.replace(':', '_')}.json"
            if key in have:
                out[sid, year] = json.loads(read(store, key, work))
            elif sid in arch and all(d in arch[sid][e] for e in elements for d in need_days):
                out[sid, year] = arch[sid]
            else:
                missing[year].append(sid)
    n = sum(map(len, missing.values()))
    log(f"SNOTEL: {len(out)} station-winters from the archive or saved earlier; {n} to ask NRCS for")
    empty, refused = [], None
    # NRCS refusing (403) is survivable only when what is left to ask is a small share: ask no more and say which.
    small = n <= MAX_EMPTY_SHARE * (n + len(out))
    for year, ids in sorted(missing.items()):
        a, b = winter_span(year)
        for i in range(0, len(ids), 20):
            chunk = ids[i:i + 20]
            q = f"stationTriplets={','.join(chunk)}&duration=DAILY&elements={','.join(ELEMENTS)}&beginDate={a}&endDate={b + timedelta(days=1)}"
            if refused is None:
                try:
                    reply = get(f"{AWDB}/data?{q}")
                except urllib.error.HTTPError as e:
                    if e.code != 403 or not small:
                        raise
                    refused = e.code
            if refused is not None:
                empty += [f"{sid} {year}" for sid in chunk]
                if unanswered is not None:
                    unanswered += [f"{sid} {year} (HTTP {refused})" for sid in chunk]
                continue
            got = parse_awdb(reply, set(chunk))
            for sid in chunk:
                if sid in got and any(got[sid].values()):
                    out[sid, year] = got[sid]
                    put(store, f"{PREFIX}awdb/{year}/{sid.replace(':', '_')}.json", json.dumps(got[sid]).encode(), have)
                else:
                    empty.append(f"{sid} {year}")     # not saved: asked again next run
    if refused is not None:
        log(f"SNOTEL: NRCS refused the request (HTTP {refused}); not asked again. Those still unanswered are counted as missing")
    if empty:
        log(f"SNOTEL: {len(empty)} station-winters with no readings at all (missing, not zero): {', '.join(empty)}")
    # A rerun asks only for what is still missing, so "all empty" is expected when that is the few stations with nothing
    # to give. It is a fault only when it is also a real share of everything wanted.
    if n and len(empty) == n and not small:
        raise Failed(f"NRCS AWDB: every station asked for came back without readings ({n} of {n + len(out)} station-winters)")
    return out


def gains(st: dict, d: date):
    """Raw daily gains of one station: (PREC, WTEQ, TMAX), None where a reading is missing."""
    a, b = d.isoformat(), (d + timedelta(days=1)).isoformat()
    g = [None if a not in st[e] or b not in st[e] else round(st[e][b] - st[e][a], 3) for e in ("PREC", "WTEQ")]
    return g[0], g[1], st["TMAX"].get(a)


def climo(pairs, readings) -> list[tuple[str, float]]:
    out = []
    for p in pairs:
        lo_sum = hi_sum = 0.0
        for y in CLIMO_YEARS:
            lo, hi = readings.get((p["low"], y)), readings.get((p["high"], y))
            if not lo or not hi:
                continue
            for d in days(*winter_span(y)):
                (pl, sl, _), (ph, sh, _) = gains(lo, d), gains(hi, d)
                a, b = qc_gain(pl, sl), qc_gain(ph, sh)
                if a is not None and b is not None:
                    lo_sum, hi_sum = lo_sum + a, hi_sum + b
        if lo_sum > 0 and hi_sum > 0:
            out.append((p["id"], round(hi_sum / lo_sum, 4)))
    return out


# ------------------------------------------------------------------ low boards
def node(script: str, job: dict, work: Path, out: str):
    (p := work / f"{script}.job.json").write_text(json.dumps(job))
    r = subprocess.run(["node", str(HERE / script), str(p), out])
    if r.returncode:
        raise Failed(f"{script} failed (exit {r.returncode}); its message is above")


def fetch_boards(job: dict, work: Path) -> dict[str, list]:
    """{"<source>-<state>-<month>": rows} through the live collectors' parsers."""
    out = work / "boards"
    out.mkdir(exist_ok=True)
    node("fetch_boards.mjs", job, work, str(out))
    return {p.stem: json.loads(p.read_text()) for p in out.glob("*.json")}


def board_readings(store, have, work, boards, winter, fetch=fetch_boards):
    """{(board, date): {"precip_mm": x, "snow_in": y}} for morning reports of one winter. Archive, then saved, then the source."""
    a, b = winter
    months = months_of(a, b + timedelta(days=1))
    by_id = {x["id"]: x for x in boards}
    rows = []                                                       # (station, valid_end epoch, period, variable, value)
    in_arch = set()
    for source in ("cocorahs", "nws-coop"):
        ids = [x["id"] for x in boards if x["source"] == source]
        if not ids:
            continue
        got = archive_query(store, source, months, f"station_id IN {quoted(ids)} AND variable IN ('precip_24h', 'new_snow_24h')",
                            "station_id, CAST(floor(epoch(valid_end)) AS BIGINT), period_label, variable, value")
        for r in got:
            in_arch.add((r[0], datetime.fromtimestamp(r[1], timezone.utc).strftime("%Y-%m")))
        rows += got
    job = {"cocorahs": [], "coop": []}
    for m in months:
        first = max(a, date.fromisoformat(f"{m}-01"))
        last = min(b + timedelta(days=1), (date.fromisoformat(f"{m}-01") + timedelta(days=32)).replace(day=1) - timedelta(days=1))
        miss = [x for x in boards if (x["id"], m) not in in_arch]
        for source, kind in (("cocorahs", "cocorahs"), ("nws-coop", "coop")):
            for st in sorted({board_state(x) for x in miss if x["source"] == source}):
                key = f"{PREFIX}boards/{source}-{st}-{m}.json"
                if key in have:
                    continue
                req = {"state": st, "from": first.isoformat(), "to": last.isoformat()}
                if source == "cocorahs":
                    req["stations"] = {x["id"]: {"lat": x["lat"], "lon": x["lon"], "elevation_m": x["elev_m"]}
                                       for x in boards if x["source"] == source and board_state(x) == st}
                job[kind].append(req)
    n = len(job["cocorahs"]) + len(job["coop"])
    log(f"boards: {len(in_arch)} board-months in the archive; {n} state-months to fetch")
    if n:
        for name, got in fetch(job, work).items():
            put(store, f"{PREFIX}boards/{name}.json", json.dumps(got).encode(), have)
    for key in sorted(k for k in have if k.startswith(f"{PREFIX}boards/")):
        source = "cocorahs" if "/cocorahs-" in key else "nws-coop"
        for r in json.loads(read(store, key, work)):
            sid = r["station_id"]
            if sid in by_id and by_id[sid]["source"] == source and r["variable"] in ("precip_24h", "new_snow_24h") and (sid, r["valid_end"][:7]) not in in_arch:
                end = int(datetime.fromisoformat(r["valid_end"].replace("Z", "+00:00")).timestamp())
                rows.append((sid, end, r["period_label"], r["variable"], r["value"]))
    out, skipped = {}, 0
    for sid, end, period, var, value in rows:
        local = datetime.fromtimestamp(end, ZoneInfo(by_id[sid]["tz"]))
        if period != "24h" or value is None or not 5 <= local.hour <= 10:
            skipped += 1
            continue
        d = local.date() - timedelta(days=1)
        if a <= d <= b:
            out.setdefault((sid, d), {})["precip_mm" if var == "precip_24h" else "snow_in"] = value if var == "precip_24h" else value / 2.54
    log(f"boards: {len(out)} board-days with a morning report; {skipped} report values not usable (not a morning 24 h reading)")
    return out


def board_state(board) -> str:
    """CoCoRaHS ids start with the state; COOP boards carry their resort's state."""
    return board["id"].split("-")[0] if board["source"] == "cocorahs" else board["state"]


# ------------------------------------------------------------------ the blend replay
def replay_blend(store, have, work, resorts, year: int, nbm_levels, board_resorts=(), leads=LEADS) -> tuple[dict, dict]:
    """({(resort, local date, lead): day}, the same for the boards' 07:00-07:00 days) from the archived Previous Runs hourly
    replies, through the live JS."""
    job = {"leads": leads, "resorts": [], "nbm": nbm_levels, "boardResorts": sorted(board_resorts)}
    lost = []
    for r in resorts:
        raw = {}
        for m in MODELS:
            key = f"raw/source=open-meteo-previous-runs/backfill/om-{r['id']}-{m}-{year}.json.gz"
            listed = store.list(key)
            if key not in listed:
                lost.append(key)
                continue
            raw[m] = str(store.get(key, work / "raw" / f"{r['id']}-{m}.json.gz"))
        job["resorts"].append({"id": r["id"], "region": r["region"], "tz": r["tz"], "midM": r["mid_m"], "raw": raw})
    if lost:
        raise Failed(f"Open-Meteo Previous Runs: {len(lost)} saved replies are not in the store, e.g. {lost[:3]}; run the backfill, "
                     "the blend is not replayed with a model silently left out")
    out = str(work / "blend-days.json")
    node("replay_blend.mjs", job, work, out)
    doc = json.loads(Path(out).read_text())
    log(f"blend replay: {len(doc['resorts'])} resorts, setup {doc['setup']}")
    return tuple({(rid, d["date"], d["lead"]): d for rid, ds in doc[k].items() for d in ds} for k in ("resorts", "boardDays"))


def replay_counts(days_by_key: dict, winter, label: str) -> dict:
    """Of the replayed days inside the winter: how many had fewer than every model, and how many fell back to the 2 C rule."""
    a, b = (d.isoformat() for d in winter)
    used = [d for (_, when, _), d in days_by_key.items() if a <= when <= b]
    return {f"{label} replay days": len(used), f"{label} replay days with fewer than {len(MODELS)} models": sum(d["models"] < len(MODELS) for d in used),
            f"{label} replay days on the 2 C snow-line fallback": sum(d.get("snowSrc") == "2c-fallback" for d in used)}


def sha256(path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check_lists(lists_path, stations_path, boards_path):
    """The frozen lists must be exactly what the picker makes from the saved station lists: pairs, guard AND boards."""
    frozen = json.loads(Path(lists_path).read_text())
    again = F.build(json.loads(Path(stations_path).read_text()), json.loads(Path(boards_path).read_text()))
    again["inputs_sha256"] = {"snotel": sha256(stations_path), "boards": sha256(boards_path)}
    again = json.loads(json.dumps(again))
    differs = sorted(k for k in set(again) | set(frozen) if again.get(k) != frozen.get(k))
    if differs:
        raise Failed(f"lists.json is not what the saved station lists give; differs in: {', '.join(differs)}. Nothing extracted")
    log("lists.json rebuilt from both saved station lists: identical")


def nbm_snow_levels(store, ids, winter):
    """The archived NBM snow level at the resort points, 12Z cycles, in nbm-line.js's shape."""
    a, b = winter
    if not ids:
        return {}
    got = {}
    for rid, issued, vs, var, value in archive_query(
            store, "nbm", months_of(a - timedelta(days=4), b),
            f"parser_version = 'nbm-3' AND variable IN ('precip', 'snow_level_min', 'snow_level_max') AND resort_id IN {quoted(ids)} "
            "AND hour(issued_at) = 12",
            "resort_id, CAST(floor(epoch(issued_at)) AS BIGINT), CAST(floor(epoch(valid_start)) AS BIGINT), variable, value"):
        got.setdefault((rid, issued, vs), {})[var] = value
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    out = {}
    for (rid, issued, vs), v in sorted(got.items()):
        out.setdefault(rid, {}).setdefault(iso(issued), []).append([iso(vs), v.get("precip"), v.get("snow_level_min"), v.get("snow_level_max")])
    log(f"NBM snow line: archive cycles for {len(out)} of {len(ids)} board resorts")
    return out


def board_snow_in(day, rid, slr, mid_m, elev_m) -> float:
    """Today's snow at the board's height, inches: anchor.height_profile with the line's ramp (the sheet's rule by height)."""
    prof = anchor.height_profile({"resorts": {rid: {"days": [day]}}}, rid, [day["date"]], slr, mid_m, [elev_m], nbm_ramp=True)
    return prof[day["date"]][0] / 2.54


# ------------------------------------------------------------------ main
def resort_table() -> dict:
    """The western resorts of the frozen lists, with the region and time zone the blend and the clock need."""
    app = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
    return {r["id"]: {**r, "region": app[r["id"]]["region"], "tz": app[r["id"]]["tz"]} for r in F.western_resorts()}


def write_csv(path: Path, head: str, rows):
    with open(path, "w", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(head.split())
        w.writerows([["" if x is None else x for x in r] for r in rows])


def input_hash(files) -> str:
    h = hashlib.sha256()
    for p in [*files, HERE / "ewg-1.json", HERE / "core.py", HERE / "extract.py", HERE / "replay_blend.mjs", HERE / "fetch_boards.mjs",
              ROOT / "public/blend.json", ROOT / "public/slr.json", ROOT / "public/flags.json", ROOT / "public/blend-factor-overrides.json"]:
        h.update(Path(p).read_bytes())
    return h.hexdigest()[:16]


OUTPUTS = ("readings.csv", "lines.csv", "guard.csv", "climo.csv")


def extract(a, fetch=fetch_cycle, dem=dem_cell_heights, awdb=awdb_get, boards_fetch=fetch_boards) -> int:
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    work = Path(a.work or tempfile.mkdtemp(prefix="ewg-"))
    work.mkdir(parents=True, exist_ok=True)
    boards_json = Path(a.boards or Path(a.stations).with_name("boards.json"))
    check_lists(a.lists, a.stations, boards_json)
    stamp = input_hash([a.lists, a.stations, boards_json])
    if (out / "_done.json").exists() and json.loads((out / "_done.json").read_text())["inputs"] == stamp:
        log(f"extract: {out} already holds the result for these inputs ({stamp}); nothing to do")
        return 0
    store = Store(a.store)
    have = set(store.list(PREFIX))
    saved = f"{PREFIX}extract/{stamp}/"
    if saved + "_done.json" in have:
        for name in (*OUTPUTS, "_done.json"):
            store.get(saved + name, out / name)
        log(f"extract: already saved at {saved} for these inputs; downloaded, nothing was pulled or computed")
        return 0

    lists = json.loads(Path(a.lists).read_text())
    offsets = {s["stationTriplet"]: float(s["dataTimeZone"]) for s in json.loads(Path(a.stations).read_text()) if s.get("dataTimeZone") is not None}
    station = {s["id"]: s for s in lists["stations"]}
    pairs = [p for p in lists["pairs"] if not p["forward_only"]]
    guards = [g for g in lists["guard"] if not g["forward_only"]]
    resorts = resort_table()
    decide = next(w for w in WINTERS.values() if w[3] == "decide")
    boards = [{**b, "tz": resorts[b["resort"]]["tz"], "state": resorts[b["resort"]]["state"]} for b in lists["boards"]]
    guard_resorts = sorted({g["resort"] for g in guards} | {b["resort"] for b in boards})
    test_ids = sorted({x for p in pairs for x in (p["low"], p["high"])} | {g["id"] for g in guards})
    for sid in test_ids:
        log(f"station {sid}: daily readings are stamped in UTC{offsets[sid]:+g}")

    # readings
    pair_ids = {x for p in pairs for x in (p["low"], p["high"])}
    want = {w[0].year: set(test_ids) for w in WINTERS.values()} | {y: set(pair_ids) for y in CLIMO_YEARS}
    unanswered = []
    readings = snotel_readings(store, have, work, want, offsets, awdb, unanswered)
    rows, blank = [], 0
    for _, (first, last, *_rest) in sorted(WINTERS.items()):
        for sid in test_ids:
            st = readings.get((sid, first.year))
            for d in days(first, last):
                p, s, t = gains(st, d) if st else (None, None, None)
                blank += p is None
                rows.append([sid, d.isoformat(), p, s, t])
    write_csv(out / "readings.csv", "station date prec_gain_mm swe_gain_mm tmax_c", rows)
    write_csv(out / "climo.csv", "pair ratio", climo(pairs, readings))
    log(f"readings.csv: {len(rows)} station-days, {blank} without a gauge gain")

    # NBM and terrain
    cycles = cycles_for(WINTERS)
    grid = ensure_nbm(store, have, work, cycles, a.time_budget_min * 60 if a.time_budget_min else None, fetch)
    places = [(p["mid_lat"], p["mid_lon"]) for p in pairs] + [resorts[r]["pt"] for r in guard_resorts] \
        + [(station[g["id"]]["lat"], station[g["id"]]["lon"]) for g in guards]
    z_all = ensure_heights(store, have, work, grid, places, dem)
    cells = np.where(np.isfinite(z_all))[0]
    z, clat, clon = z_all[cells], grid["lat"][cells], grid["lon"][cells]
    pt = lambda lat, lon: Point(lat, lon, clat, clon)  # noqa: E731
    pair_pt = {p["id"]: pt(p["mid_lat"], p["mid_lon"]) for p in pairs}
    resort_pt = {r: pt(*resorts[r]["pt"]) for r in guard_resorts}
    st_pt = {g["id"]: pt(station[g["id"]]["lat"], station[g["id"]]["lon"]) for g in guards}

    # guard inputs that do not come from NBM grids
    veto_ids = sorted({b["resort"] for b in boards})
    blend, board_blend = replay_blend(store, have, work, [resorts[r] for r in guard_resorts], decide[0].year,
                                      nbm_snow_levels(store, veto_ids, decide[:2]), veto_ids) if guard_resorts else ({}, {})
    replayed = {**replay_counts(blend, decide[:2], "calendar"), **replay_counts(board_blend, decide[:2], "board")}
    log("blend replay: " + "; ".join(f"{v} {k}" for k, v in replayed.items()))
    obs_board = board_readings(store, have, work, boards, decide[:2], boards_fetch) if boards else {}
    slr = json.loads((ROOT / "public/slr.json").read_text())

    lines, guard, count = [], [], Counter()
    have_cycles = set(cycles)
    by_cycle = defaultdict(list)                       # cycle -> [(date, lead, winter)]
    for _, w in sorted(WINTERS.items()):
        for d in days(w[0], w[1]):
            for L in LEADS:
                c = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=L)
                assert c in have_cycles
                by_cycle[c].append((d, L, w))
    for n, (c, todo) in enumerate(sorted(by_cycle.items()), 1):
        fields = unpack_cut(read(store, cycle_key(c), work), cells)
        for d, L, w in todo:
            water, snow = day_sum(fields, "apcp", ends_06z(L)), day_sum(fields, "asnow", ends_06z(L))
            for p in pairs:
                q = pair_pt[p["id"]]
                try:
                    if water is None or not math.isfinite(water[q.nearest]):
                        raise core.Missing("block")
                    ln = line_at(q, water, z, p["mid_m"])
                except core.Missing:
                    count["line rows not written: NBM missing"] += 1
                    continue
                lines.append([p["id"], d.isoformat(), L, w[2], round(float(water[q.nearest]), 3), int(ln.ok)]
                             + ([ln.a, ln.b, ln.lo_m, ln.hi_m, ln.mid_m] if ln.ok else [None] * 5))
            if w[3] != "decide":
                continue
            fitted = {}

            def resort_line(rid, total, tag):
                if (rid, tag) not in fitted:
                    try:
                        fitted[rid, tag] = None if total is None else line_at(resort_pt[rid], total, z, resorts[rid]["mid_m"])
                    except core.Missing:
                        fitted[rid, tag] = None
                return fitted[rid, tag]

            for g_ in guards:
                sid, rid = g_["id"], g_["resort"]
                day, ln = blend.get((rid, d.isoformat(), L)), resort_line(rid, water, "06z")
                if day is None or ln is None or snow is None:
                    count["snotel guard rows not written: NBM or blend missing"] += 1
                    continue
                h = station[sid]["elev_m"]
                live = rho_live(st_pt[sid], resort_pt[rid], h, snow, z)
                fix = rho_fix(ln, st_pt[sid], h, water, z) if ln.ok else live
                st = readings.get((sid, w[0].year))
                prec, swe, _ = gains(st, d) if st else (None, None, None)
                guard.append([sid, "snotel", d.isoformat(), L, 0, day["water"], round(float(core.factor(ln, h)), 5),
                              None if live is None else round(live, 5), None if fix is None else round(fix, 5), qc_gain(prec, swe),
                              None, None, None, "cold" if day["t"] < COLD_BELOW_C else "warm"])
            board_water = day_sum(fields, "apcp", ends_12z(L))
            for b in boards:
                rid = b["resort"]
                day, ln = board_blend.get((rid, d.isoformat(), L)), resort_line(rid, board_water, "12z")
                if day is None or ln is None:
                    count["board guard rows not written: NBM or blend missing"] += 1
                    continue
                g = float(core.factor(ln, b["elev_m"]))
                live = board_snow_in(day, rid, slr, resorts[rid]["mid_m"], b["elev_m"])
                o = obs_board.get((b["id"], d), {})
                mm = qc_gain(o.get("precip_mm"), None)
                guard.append([b["id"], "board", d.isoformat(), L, 0, day["water"], round(g, 5), None, None, mm,
                              None if o.get("snow_in") is None else round(o["snow_in"], 2), round(live, 3), round(live * g, 3),
                              "cold" if day["t"] < COLD_BELOW_C else "warm"])
        if n % 50 == 0 or n == len(by_cycle):
            log(f"lines and guard: {n}/{len(by_cycle)} cycles")
    write_csv(out / "lines.csv", "pair date lead nbm_version water_mid_mm ok a b lo_m hi_m mid_m", lines)
    write_csv(out / "guard.csv", "station kind date lead paid water_mm g rho_live rho_fix obs_mm obs_snow_in live_snow_in fix_snow_in type", guard)
    log(f"lines.csv: {len(lines)} rows; guard.csv: {len(guard)} rows; " + "; ".join(f"{v} {k}" for k, v in sorted(count.items())))
    done = {"inputs": stamp, "snotel_refused": unanswered, "lists_sha256": sha256(a.lists), "rules_sha256": sha256(HERE / "ewg-1.json"), "replay": replayed, "rows": {"readings": len(rows), "lines": len(lines), "guard": len(guard)}, "not_written": dict(count),
            "at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "choices": __doc__.split("Choices", 1)[1].strip()}
    (out / "_done.json").write_text(json.dumps(done, indent=1) + "\n")
    for name in (*OUTPUTS, "_done.json"):                   # the marker last: it means the rest is there
        if saved + name not in have:
            put(store, saved + name, (out / name).read_bytes(), have)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    for k in ("--lists", "--stations", "--store", "--out"):
        ap.add_argument(k, required=True)
    ap.add_argument("--work")
    ap.add_argument("--boards")
    ap.add_argument("--time-budget-min", type=int)
    return extract(ap.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
