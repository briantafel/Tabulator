"""Gridded NBM -> per-SNOTEL-station values, using the terrain map's OWN code (sketch.downscale_parts through
terrain_pilot.per_day_snow, imported, never reimplemented). Shared by the prospective archive (downscale_archive.py,
every terrain-refresh cycle) and the retrospective extractor (scripts/verify/downscale_extract.py).

What a station record holds, per NBM cycle and local day (all as issued, nothing tuned):
  cell     the NBM cell nearest the station: APCP (mm, sum of the day's 6 h blocks) and ASNOW (in)
  ds       the terrain downscale at the station: base (NBM field interpolated to the station), gradient (in per 1000 ft,
           >= 0), smoothed cell height (ft) and the station's own surveyed height -> ASNOW_ds = max(0, base + grad x
           (H - zbar) / 1000); the same A + G x H the map draws (terrain_pilot.per_day_snow), at the station's height
  liquid   ds_liquid_mm = APCP_cell x ASNOW_ds / ASNOW_cell  (the gates' definition: cell + (ASNOW_ds - ASNOW_cell) / r,
           r = the cell's own ASNOW/APCP); ASNOW_cell < 0.1 in -> ds = cell (no pattern), flagged
and, when the station is within `resort_max_km` of an app resort, the ANCHORED map value (anchor.py, live_grid.field_prof):
  F = S(H) x clamp((N + 0.5) / (n(H) + 0.5), 0, 1.5), with every input kept (S, N, n, rho, blend total, blend point...).
  N is the downscaled NBM value at the station WITHOUT the map's Gaussian blur (the blur is map-specific and not
  reproducible at a point; the record says blur_applied=false).

Missing is missing: a NaN at a station's cell, a missing 6 h block, or an anchor failure raises (nothing is written for
that cycle). No paid-source value is read anywhere; public/forecast.json (snow-forecast.com, paid) is touched only for the
sheet's dates and the mid elevation (anchor.sheet_dates / mid_elevation_m), and the record says so.
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "scripts" / "archive"))

CONFIG = ROOT / "scripts" / "archive" / "downscale_stations.json"
GATES = ROOT / "scripts" / "verify" / "downscale_gates.json"
SCHEMA = "downscale-points/1"
EXTRACT_VERSION = "dsp-1"
FT_PER_M = 3.28084
IN_PER_M = 39.3701
AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
# Blend inputs known to be public NWP. A new name must be classified (paid or public) by a person before it is archived.
PUBLIC_BLEND_MODELS = {"ecmwf_ifs025", "gem_seamless", "gfs_seamless", "hrrr"}
NOAA_BUCKET = "noaa-nbm-grib2-pds"


class PointsError(SystemExit):
    """Loud failure: nothing is archived for the cycle."""


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# ------------------------------------------------------------------ switch + config
def switch_on(flags_path: str | None = None) -> bool:
    """public/flags.json `terrain.pointArchive` == "on" (env POINT_ARCHIVE=on|off overrides, for pilots). Missing = off."""
    env = os.environ.get("POINT_ARCHIVE")
    if env:
        return env.strip().lower() == "on"
    try:
        return json.loads(Path(flags_path or ROOT / "public" / "flags.json").read_text()).get("terrain.pointArchive") == "on"
    except Exception:  # noqa: BLE001
        return False


def load_config(path: Path | None = None) -> dict:
    cfg = json.loads(Path(path or CONFIG).read_text())
    for k in ("version", "tz", "box", "px", "stations"):
        if k not in cfg:
            raise PointsError(f"downscale config: missing {k!r}")
    if not cfg["stations"]:
        raise PointsError("downscale config has no stations yet: run `downscale_archive.py --resolve` (the workflow's gate step does it)")
    seen = set()
    for s in cfg["stations"]:
        for k in ("triplet", "name", "lat", "lon", "elev_ft"):
            if s.get(k) in (None, ""):
                raise PointsError(f"station {s.get('triplet')}: missing {k!r}")
        if s["triplet"] in seen:
            raise PointsError(f"duplicate station {s['triplet']}")
        seen.add(s["triplet"])
        W, S, E, N = cfg["box"]
        if not (S + 0.1 < s["lat"] < N - 0.1 and W + 0.1 < s["lon"] < E - 0.1):
            raise PointsError(f"station {s['triplet']} is within 0.1 deg of the box edge: the gradient fit would be clipped")
    return cfg


def nbm_version(cycle: datetime, gates_path: Path | None = None) -> str:
    """NBM version by cycle date, from the pre-registered strata (downscale_gates.json). Outside every stratum: 'unlabelled'
    (reported, never guessed)."""
    strata = json.loads(Path(gates_path or GATES).read_text())["strata"]["nbm_version"]
    d = cycle.date().isoformat()
    for name, (lo, hi) in strata.items():
        if lo <= d and (hi is None or d <= hi):
            return name
    return "unlabelled"


# ------------------------------------------------------------------ NBM fetch (the same bucket, idx and decoder as scripts/archive/nbm.py)
def nbm_key(cycle: datetime, lead: int) -> str:
    return f"blend.{cycle:%Y%m%d}/{cycle:%H}/core/blend.t{cycle:%H}z.core.f{lead:03d}.co.grib2"


class Gap(Exception):
    """A block NOAA does not have: a recorded gap, never filled."""


def _decode(raw: bytes, with_ll: bool = False):
    """Values in natural order (NaN where the GRIB says missing); coordinates only when asked (they cost as much as the values)."""
    import eccodes
    from regional_eps import natural_order
    gid = eccodes.codes_new_from_message(raw)
    try:
        vals = np.asarray(natural_order(gid, eccodes.codes_get_values(gid)), dtype="float64")
        miss = eccodes.codes_get(gid, "missingValue")
        lat = np.asarray(eccodes.codes_get_array(gid, "latitudes")) if with_ll else None
        lon = np.asarray(eccodes.codes_get_array(gid, "longitudes")) if with_ll else None
    finally:
        eccodes.codes_release(gid)
    vals[vals == miss] = np.nan
    return vals, lat, (np.where(lon > 180, lon - 360, lon) if with_ll else None)


def fetch_cycle(cycle: datetime, leads: list[int], crop: tuple[float, float, float, float], workers: int = 8) -> dict:
    """ASNOW (m) and APCP (mm) 6 h blocks ending at each lead, cropped to `crop` (W, S, E, N) so a cycle is ~60k cells.
    Returns {"lat", "lon", "asnow": {lead: arr}, "apcp": {lead: arr}, "keys": {...}}. A 404 (file or block) is a Gap."""
    import nbm
    W, S, E, N = crop

    def get(lead):
        key = nbm_key(cycle, lead)
        try:
            idx = nbm.parse_idx(nbm.http(f"{nbm.BUCKET_URL}/{key}.idx").decode())
        except Exception as e:  # noqa: BLE001
            if "404" in str(e) or "403" in str(e) or "Not Found" in str(e):
                raise Gap(f"{key}: {e}") from e
            raise
        out = {}
        for name, var in (("asnow", "ASNOW"), ("apcp", "APCP")):
            rng = nbm.pick(idx, var, "surface", f"{lead - 6}-{lead} hour acc fcst")
            if rng is None:
                raise Gap(f"{key}: no 6 h {var} ({lead - 6}-{lead}) in the .idx")
            out[name] = nbm.http(f"{nbm.BUCKET_URL}/{key}", headers={"Range": f"bytes={rng[0]}-{rng[1]}"})
        return lead, out

    with ThreadPoolExecutor(max_workers=workers) as pool:
        raws = dict(pool.map(get, leads))
    res = {"asnow": {}, "apcp": {}, "keys": {l: nbm_key(cycle, l) for l in leads}}
    sel = None
    for lead in leads:
        for name in ("asnow", "apcp"):
            vals, lat, lon = _decode(raws[lead][name], with_ll=sel is None)
            if sel is None:
                sel = np.where((lat > S) & (lat < N) & (lon > W) & (lon < E))[0]
                if sel.size < 1000:
                    raise PointsError(f"NBM grid has only {sel.size} cells in the crop box; wrong grid?")
                res["lat"], res["lon"], res["n_full"] = lat[sel], lon[sel], int(lat.size)
            elif vals.size != res["n_full"]:
                raise PointsError(f"NBM grid size changed inside one cycle ({vals.size} vs {res['n_full']})")
            v = vals[sel]
            if name == "asnow":
                if np.nanmax(v) > 4.0 or np.nanmin(v) < 0:
                    raise PointsError(f"implausible 6 h ASNOW {np.nanmin(v)}..{np.nanmax(v)} m at f{lead:03d}")
            elif np.nanmax(v) > 400 or np.nanmin(v) < 0:
                raise PointsError(f"implausible 6 h APCP {np.nanmin(v)}..{np.nanmax(v)} mm at f{lead:03d}")
            res[name][lead] = v
    return res


# ------------------------------------------------------------------ geometry
def km_xy(lat, lon, lat0):
    k = math.cos(math.radians(lat0)) * 111.32
    return np.column_stack([np.asarray(lon) * k, np.asarray(lat) * 111.32])


def nearest_cell(lat, lon, st_lat, st_lon, lat0):
    from scipy.spatial import cKDTree
    d, i = cKDTree(km_xy(lat, lon, lat0)).query(km_xy([st_lat], [st_lon], lat0))
    return int(i[0]), float(d[0])


def local_days(cycle: datetime, tz: str, leads) -> list[dict]:
    """Local days with at least one of the given 6 h blocks (block mid inside the day): {date, blocks: [end leads], complete}.
    `leads`: the block end-leads available (a list), or the last lead (an int: 6, 12 ... up to it)."""
    z = ZoneInfo(tz)
    ls_all = list(range(6, leads + 1, 6)) if isinstance(leads, int) else sorted(leads)
    out = {}
    for t in ls_all:
        mid = (cycle + timedelta(hours=t - 3)).astimezone(z)
        out.setdefault(mid.date().isoformat(), []).append(t)
    # complete = all four 6 h blocks that make the day exist in this cycle (the first and last day usually are not)
    return [{"date": d, "blocks": ls, "complete": len(ls) == 4, "lead_end_h": ls[-1]} for d, ls in sorted(out.items())]


def apcp_for_day(blocks_apcp: dict, ls: list[int]) -> np.ndarray:
    return sum(blocks_apcp[l] for l in ls)


def to_station_idx(cfg, lat, lon):
    lat0 = (cfg["box"][1] + cfg["box"][3]) / 2
    return [nearest_cell(lat, lon, s["lat"], s["lon"], lat0) for s in cfg["stations"]]


def bilinear(rgi, la, lo):
    v = rgi(np.array([[la, lo]]))
    return float(np.asarray(v).ravel()[0])


class Geometry:
    """The map's box at the map's own resolution (terrain_pilot.set_box + dem_wide), built once per process.
    The sketch module keeps the box in globals, so only one Geometry is active at a time (activate())."""

    def __init__(self, box, px, lat, lon, dem_loader=None, rid=None):
        import sketch as sk
        import terrain_pilot as tp
        self.tp, self.sk, self.box, self.px = tp, sk, tuple(box), int(px)
        tp.set_box(self.box, self.px)
        self.W_PX, self.H_PX = sk.W_PX, sk.H_PX
        t = time.time()
        self.dem = (dem_loader or (lambda b, w, h: tp.dem_wide(b, w, h, rid=rid)))(self.box, self.W_PX, self.H_PX)
        self.dem = np.asarray(self.dem, dtype="float32")
        self.dem_s = round(time.time() - t, 1)
        self.to_in = sk.nbm_interp(lat, lon)
        self.lat, self.lon = lat, lon
        self.ys = np.linspace(self.box[3], self.box[1], self.H_PX)[::-1]      # ascending, as per_day_snow builds it
        self.xs = np.linspace(self.box[0], self.box[2], self.W_PX)

    def activate(self):
        self.tp.set_box(self.box, self.px)

    def dem_ft_at(self, la, lo) -> float:
        from scipy.interpolate import RegularGridInterpolator
        f = RegularGridInterpolator((self.ys, self.xs), self.dem[::-1].astype("float64"), bounds_error=True)
        return bilinear(f, la, lo) * FT_PER_M


def run_downscale(geo: Geometry, cycle: datetime, tz: str, days: list[dict], asnow_blocks: dict):
    """terrain_pilot.per_day_snow, unchanged, for the given local days. Returns (parts, captured) where captured holds
    each day's (base_in, grad, zbar_ft) pixel grids as downscale_parts returned them (a recording wrapper; the call and
    its result are untouched)."""
    tp, sk = geo.tp, geo.sk
    geo.activate()
    captured = []
    orig = sk.downscale_parts

    def rec(*a, **k):
        out = orig(*a, **k)
        captured.append(out)
        return out

    anc = {"A": __import__("anchor"), "dates": [d["date"] for d in days], "tz": tz}
    blocks = [(l, v) for l, v in sorted(asnow_blocks.items())]
    sk.downscale_parts = rec
    try:
        _, info, parts = tp.per_day_snow(anc, cycle, geo.lat, geo.lon, blocks, geo.to_in, geo.dem, geo.box, {})
    finally:
        sk.downscale_parts = orig
    if len(captured) != len(days):
        raise PointsError(f"downscale_parts ran {len(captured)} times for {len(days)} days")
    return parts, captured, info


def station_day_values(geo, st, parts, captured, day_i, cell_asnow_in, cell_apcp_mm):
    """One station, one day: the numbers in the module docstring."""
    from scipy.interpolate import RegularGridInterpolator
    la, lo, H_ft = st["lat"], st["lon"], float(st["elev_ft"])
    base_px, grad_px, zbar_px = captured[day_i]
    rgi = lambda a: RegularGridInterpolator((geo.ys, geo.xs), a[::-1], bounds_error=True)  # noqa: E731
    base, grad_raw, zbar = (bilinear(rgi(a), la, lo) for a in (base_px, grad_px, zbar_px))
    A = bilinear(parts["A"][day_i], la, lo)      # production's A_d and G_d (G zeroed on a day with no positive gradient anywhere)
    G = bilinear(parts["G"][day_i], la, lo)
    ds_in = max(0.0, A + G * H_ft / 1000.0)
    flat = bool(not (np.isfinite(grad_px).all() and float(grad_px.max()) > 0))
    out = {"base_in": round(base, 4), "grad_in_per_kft": round(G, 4), "grad_raw_in_per_kft": round(grad_raw, 4),
           "zbar_ft": round(zbar, 1), "A_in": round(A, 4), "station_ft": H_ft, "asnow_ds_in": round(ds_in, 4),
           "flat_day": flat, "cell_asnow_in": round(cell_asnow_in, 4), "cell_apcp_mm": round(cell_apcp_mm, 3)}
    if cell_asnow_in < 0.1:
        out.update(no_pattern=True, ratio_mm_per_mm=None, ds_liquid_mm=round(cell_apcp_mm, 3))
    elif cell_apcp_mm <= 0:
        # ASNOW >= 0.1 in with APCP exactly 0 (NBM quantises APCP to 0.254 mm): the ratio r is undefined, but the gates' ds =
        # cell + (ASNOW_ds - ASNOW_cell) x APCP / ASNOW_cell is APCP x ASNOW_ds / ASNOW_cell = 0, a computed value, not a gap.
        out.update(no_pattern=False, ratio_mm_per_mm=None, ds_liquid_mm=0.0, ratio_undefined=True)
    else:
        r = cell_asnow_in * 25.4 / cell_apcp_mm
        out.update(no_pattern=False, ratio_mm_per_mm=round(r, 3), ds_liquid_mm=round(cell_apcp_mm * ds_in / cell_asnow_in, 3))
    return out


# ------------------------------------------------------------------ the anchored map value at a station
def resort_record(rid):
    rs = json.loads((ROOT / "src" / "data" / "resorts.json").read_text())["resorts"]
    r = next((x for x in rs if x["id"] == rid), None)
    if not r:
        raise PointsError(f"resort {rid} not in src/data/resorts.json")
    return r


def anchored_for_station(geo, tp_anc, st, parts, day_dates):
    """F = S(H) x clamp((N + c) / (n(H) + c), 0, rho_max) for the sheet's window, with every input. tp_anc is
    terrain_pilot.anchor_setup's result for the station's resort."""
    A = tp_anc["A"]
    H_ft, H_m = float(st["elev_ft"]), float(st["elev_ft"]) / FT_PER_M
    idx = []
    for d in tp_anc["dates"]:
        if d not in day_dates:
            raise PointsError(f"anchor window day {d} is not among the NBM days {day_dates}; refusing a partial window")
        idx.append(day_dates.index(d))
    la0, lo0 = tp_anc["pt"]
    prof = A.height_profile(tp_anc["blend"], tp_anc["rid"], tp_anc["dates"], tp_anc["slr"], tp_anc["z_m"], [H_m, tp_anc["z_m"]])
    S_day = [prof[d][0] / A.CM_PER_IN for d in tp_anc["dates"]]
    S_mid = sum(prof[d][1] for d in tp_anc["dates"]) / A.CM_PER_IN
    SA = sum(bilinear(parts["A"][i], st["lat"], st["lon"]) for i in idx)
    SG = sum(bilinear(parts["G"][i], st["lat"], st["lon"]) for i in idx)
    N = max(0.0, SA + SG * H_ft / 1000.0)
    ra = [bilinear(parts["A"][i], la0, lo0) for i in idx]
    rg = [bilinear(parts["G"][i], la0, lo0) for i in idx]
    n = max(0.0, sum(ra) + sum(rg) * H_ft / 1000.0)
    S = sum(S_day)
    rho = min(A.RHO_MAX, max(0.0, (N + A.RHO_C_IN) / (n + A.RHO_C_IN)))
    want = tp_anc["total_cm"] / A.CM_PER_IN
    if abs(S_mid - want) > 0.01:
        raise PointsError(f"anchor: blend profile at the blend height is {S_mid:.3f} in, sheet total {want:.3f} in; refusing")
    return {"resort": tp_anc["rid"], "dates": tp_anc["dates"], "S_in": round(S, 4), "S_by_day_in": [round(x, 4) for x in S_day],
            "N_in": round(N, 4), "N_by_day_in": [round(max(0.0, bilinear(parts["A"][i], st["lat"], st["lon"]) + bilinear(parts["G"][i], st["lat"], st["lon"]) * H_ft / 1000.0), 4) for i in idx],
            "n_in": round(n, 4), "rho": round(rho, 4), "rho_unclamped": round((N + A.RHO_C_IN) / (n + A.RHO_C_IN), 4),
            "F_in": round(S * rho, 4), "rho_c_in": A.RHO_C_IN, "rho_max": A.RHO_MAX,
            "blend_total_in": round(want, 4), "blend_total_cm": tp_anc["total_cm"], "blend_point": list(tp_anc["pt"]),
            "blend_point_mid_m": tp_anc["z_m"], "blend_fetched": tp_anc["blend_fetched"],
            "forecast_generated": tp_anc["forecast_generated"], "blend_version": tp_anc["blend"].get("version"),
            "slr_version": tp_anc["slr"].get("version"), "blend_models": tp_anc["blend"].get("models"),
            "ref_A_in_by_day": [round(x, 4) for x in ra], "ref_G_in_per_kft_by_day": [round(x, 4) for x in rg],
            "blur_applied": False, "profile_exact_at_station_height": True}


def check_blend_public(blend: dict):
    unknown = sorted(set(blend.get("models") or []) - PUBLIC_BLEND_MODELS)
    if unknown or not blend.get("models"):
        raise PointsError(f"blend-forecast.json lists inputs {unknown or '(none)'} that are not classified public: "
                          "a person must mark them paid or public in downscale_points.PUBLIC_BLEND_MODELS before archiving")


# ------------------------------------------------------------------ one cycle -> records
def cycle_records(cfg, geo: Geometry, cycle: datetime, fetched: dict, anchors: dict | None, run_meta: dict) -> list[dict]:
    """anchors: {resort id: terrain_pilot.anchor_setup result} or None (no anchoring, e.g. the retrospective run)."""
    tz = cfg["tz"]
    leads = sorted(fetched["asnow"])
    if leads != list(range(leads[0], leads[-1] + 1, 6)) or sorted(fetched["apcp"]) != leads:
        raise PointsError(f"6 h blocks are not contiguous or ASNOW/APCP differ: {leads} vs {sorted(fetched['apcp'])} (a gap is never filled)")
    days = local_days(cycle, tz, leads)
    for d in days:
        missing = [l for l in d["blocks"] if l not in fetched["asnow"]]
        if missing:
            raise PointsError(f"{d['date']}: blocks {missing} not fetched")
    lat, lon = fetched["lat"], fetched["lon"]
    parts, captured, info = run_downscale(geo, cycle, tz, days, fetched["asnow"])
    cells = to_station_idx(cfg, lat, lon)
    ver = nbm_version(cycle)
    day_dates = [d["date"] for d in days]
    recs = []
    for st, (ci, km) in zip(cfg["stations"], cells):
        per_day = []
        for i, d in enumerate(days):
            a_in = float(sum(fetched["asnow"][l][ci] for l in d["blocks"])) * IN_PER_M
            p_mm = float(sum(fetched["apcp"][l][ci] for l in d["blocks"]))
            if not (math.isfinite(a_in) and math.isfinite(p_mm)):
                raise PointsError(f"{st['triplet']} {d['date']}: NBM value missing at the station's cell (missing is not zero)")
            start = datetime.combine(datetime.fromisoformat(d["date"]).date(), datetime.min.time(), ZoneInfo(tz)).astimezone(timezone.utc)
            per_day.append({"date": d["date"], "window_utc": [start.strftime("%Y-%m-%dT%H:%MZ"), (start + timedelta(hours=24)).strftime("%Y-%m-%dT%H:%MZ")],
                            "blocks_end_lead_h": d["blocks"], "lead_end_h": d["lead_end_h"], "complete": d["complete"],
                            **station_day_values(geo, st, parts, captured, i, a_in, p_mm)})
        rec = {"schema": SCHEMA, "extract_version": EXTRACT_VERSION, "paid": 0,
               "station": st["triplet"], "name": st["name"], "lat": st["lat"], "lon": st["lon"], "elev_ft": st["elev_ft"],
               "dem_ft_at_station": round(geo.dem_ft_at(st["lat"], st["lon"]), 1),
               "cell": {"index_in_crop": ci, "lat": round(float(lat[ci]), 5), "lon": round(float(lon[ci]), 5), "km_from_station": round(km, 3)},
               "nbm_cycle": cycle.strftime("%Y-%m-%dT%H:%M:%SZ"), "nbm_version": ver, "nbm_files": {str(l): fetched["keys"][l] for l in leads},
               "tz": tz, "days": per_day, "anchored": None, **run_meta}
        if anchors is not None and st.get("resort") in anchors:
            rec["anchored"] = anchored_for_station(geo, anchors[st["resort"]], st, parts, day_dates)
            rec["inputs_from_paid_files"] = ["public/forecast.json (snow-forecast.com): the sheet's dates and the mid elevation only; no forecast value"]
        elif anchors is not None:
            rec["anchored_note"] = f"no app resort within {cfg.get('resort_max_km', 8)} km: no anchored map value"
        recs.append(rec)
    return recs


# ------------------------------------------------------------------ station resolution (AWDB), one-off
def km_between(a, b):
    p, q = math.radians(a[0]), math.radians(b[0])
    h = math.sin((q - p) / 2) ** 2 + math.cos(p) * math.cos(q) * math.sin(math.radians(b[1] - a[1]) / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def resolve_stations(cfg_in: dict, now: datetime | None = None) -> dict:
    """Active SNOTEL stations of the configured state inside the box (AWDB), each with its nearest app resort within
    resort_max_km. Frozen into the config by --resolve, so the list never changes under a running archive."""
    import nbm
    r = cfg_in.get("resolve") or {}
    state = r.get("state", "UT")
    txt = nbm.http(f"{AWDB}/stations?stationTriplets=*:{state}:SNTL", timeout=120).decode()
    allst = json.loads(txt)
    if not isinstance(allst, list) or len(allst) < 20:
        raise PointsError(f"AWDB returned {len(allst) if isinstance(allst, list) else 'no'} stations for {state}; expected dozens")
    W, S, E, N = cfg_in["box"]
    now = now or datetime.now(timezone.utc)
    excl = set(r.get("exclude", []))
    rs = [x for x in json.loads((ROOT / "src" / "data" / "resorts.json").read_text())["resorts"]
          if not x.get("archiveOnly") and (x.get("nws") or x.get("latlon"))]
    out = []
    for s in allst:
        la, lo, el = s.get("latitude"), s.get("longitude"), s.get("elevation")
        if not all(isinstance(v, (int, float)) for v in (la, lo, el)) or s["stationTriplet"] in excl:
            continue
        if s.get("endDate") and datetime.fromisoformat(s["endDate"].replace(" ", "T")[:10]).replace(tzinfo=timezone.utc) < now:
            continue
        if not (S + 0.1 < la < N - 0.1 and W + 0.1 < lo < E - 0.1):
            continue
        near = min(((km_between((la, lo), tuple(x.get("nws") or x["latlon"])), x["id"]) for x in rs), default=(1e9, None))
        out.append({"triplet": s["stationTriplet"], "name": s.get("name", ""), "lat": la, "lon": lo, "elev_ft": el,
                    "resort": near[1] if near[0] <= cfg_in.get("resort_max_km", 8.0) else None, "resort_km": round(near[0], 1),
                    "begin_date": s.get("beginDate"), "data_tz_offset_h": s.get("dataTimeZone")})
    out.sort(key=lambda x: x["triplet"])
    if len(out) < 8:
        raise PointsError(f"only {len(out)} active SNOTEL stations in the box; G1 needs 8 (check the box and AWDB)")
    return {**cfg_in, "stations": out, "resolved_at": now.strftime("%Y-%m-%dT%H:%M:%SZ")}
