#!/usr/bin/env python3
"""Tahoe regional-map gate: the CENSUS mode (read-only). Design: claude/plan-tahoe-map-gate-2026-12-11.md (section 7, builder interface).

    python3 scripts/verify/tahoe_map_gate.py census r2 <bucket> <account_id> <outDir>   # CI: reads the archive in place
    python3 scripts/verify/tahoe_map_gate.py census local <archiveDir> <outDir>          # same, from a local archive/ tree

Only `census` exists. `hindcast` and `score` are NOT built (Brian approved the census only, 2026-12-12): they exit with that message.

WHAT IT DOES (counts only; no map value, no forecast skill, no score is computed):
  Reads the existing archive and the SNOTEL truth, rebuilds the same proxy sheet / NBM-line day inclusion the all-strata run used
  (sheet_warm_check, imported, not re-implemented), and counts what the gate's ENOUGH DATA tests (E1-E4) need:
    - held-out stations: strict-paired SNOTEL stations of the 8 Tahoe resorts, in a scene frame, <= 25 km from the nearest chip of that
      scene, |H(station) - z(station)| <= 150 m (H = the scene's cached 3DEP grid, bilinear). Every archived Tahoe SNOTEL station is
      listed with the reason it is in or out; a station in both frames goes to the scene whose nearest chip is closer.
    - station-dates observed >= 4 in (10 cm, as the all-strata run: SNOTEL reads whole inches) : raw (truth only), at lead 1 (the day
      is in the paired sample: every chip of the scene has a proxy sheet value and an NBM line that day), and any of leads 1-3 (E2).
    - storms (plan section 2): a maximal run of consecutive local dates on which >= 1 held-out station of the scene observed >= 2.5 cm,
      containing >= 1 station-day >= 10 cm. Usable stations of a storm = those with truth on EVERY date of it. A storm counts for E3
      when every date is in the lead-1 paired sample and >= 5 stations are usable.
    - the NBM grid cycles the backfill would need, and a measured per-message size of NBM's 6 h ASNOW messages from a sample of
      .idx files (read-only HTTP GET of small index files; not a backfill, nothing is stored).
    - whether the CSSL Donner Summit series (Dryad doi:10.6078/D1941T) is reachable from this runner (metadata only, nothing downloaded).
  Writes nothing to the bucket, the archive, the site or any branch. Public sources only; refuses to read or name a paid source.

THE GATE MINIMUMS it compares with (plan section 5, fixed before this run): E1 >= 8 held-out stations each with >= 1 observed >= 4 in
day, >= 3 of them >= 3 km from every chip; E2 >= 60 distinct station-dates >= 4 in; E3 >= 12 storms with >= 5 stations; E4 >= 3
held-out stations per scene.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "scripts" / "maps"))
sys.path.insert(0, str(ROOT / "scripts" / "archive"))
import snow_level_check as SL  # noqa: E402
import sheet_warm_check as SH  # noqa: E402

TAHOE = SH.RANGES["Tahoe"]
LEADS = (1, 2, 3)
NBM_WHERE = "hour(issued_at) = 12 AND valid_start < issued_at + INTERVAL 172 HOUR"
STRICT_KM, STRICT_DZ = SH.STRICT_KM, SH.STRICT_DZ
CAP_NEAR_KM = 25.0          # plan section 1: beyond it the map is NBM unanchored
H_DZ_MAX = 150.0            # plan section 1: |H(x_s) - z_s|
FAR_FROM_CHIP_KM = 3.0      # E1
CM_4IN, CM_1IN = 10.0, 2.5  # thresholds as the all-strata run (SNOTEL whole inches); 8 in = 20 cm
MIN_E1, MIN_E1_FAR, MIN_E2, MIN_E3, MIN_E3_STATIONS, MIN_E4 = 8, 3, 60, 12, 5, 3
CORE_BLOCKS_LEADS = tuple(range(24, 91, 6))   # 12z cycle: 6 h blocks whose middle is in local days cycle+1..+3 (PST): block ends f024..f090
PROBE_CYCLES = 6
DRYAD_DOI = "doi:10.6078/D1941T"


# ============================================================ pure parts (tested in test_tahoe_map_gate.py)
def km_between(lat1, lon1, lat2, lon2):
    p = math.pi / 180
    a = math.sin((lat2 - lat1) * p / 2) ** 2 + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lon2 - lon1) * p / 2) ** 2
    return 12742.0 * math.asin(math.sqrt(a))


def winter_of(d):
    y = d.year if d.month >= 10 else d.year - 1
    return f"{y}-{str(y + 1)[2:]}"


def chip_lonlat(scene, cfg, cell):
    """Chip positions (lon, lat) from dot_css, in the scene's linear frame (regional_app.build_scene: render = grid cells x CELL px)."""
    import regional_app as RA
    gw, gh = RA.grid_dims(cfg)[:2]
    W, S, E, N = scene["bbox_lonlat"]
    rw, rh = gw * cell, gh * cell
    out = {}
    for c in scene["chips"]:
        x, y = c["dot_css"][0] * cfg["dpr"], c["dot_css"][1] * cfg["dpr"]
        out[c["id"]] = (W + x / rw * (E - W), N - y / rh * (N - S))
    return out


def height_at(H, bbox, lon, lat):
    """Bilinear H (metres) at a point of the scene's grid H[gh, gw]; build_scene's linear frame: row = (N - lat)/(N - S)*gh - 0.5."""
    W, S, E, N = bbox
    gh, gw = H.shape
    r = (N - lat) / (N - S) * gh - 0.5
    c = (lon - W) / (E - W) * gw - 0.5
    r = min(max(r, 0.0), gh - 1.0)
    c = min(max(c, 0.0), gw - 1.0)
    r0, c0 = min(int(math.floor(r)), gh - 2), min(int(math.floor(c)), gw - 2)
    fr, fc = r - r0, c - c0
    return float((1 - fr) * ((1 - fc) * H[r0, c0] + fc * H[r0, c0 + 1]) + fr * ((1 - fc) * H[r0 + 1, c0] + fc * H[r0 + 1, c0 + 1]))


def in_bbox(bbox, lon, lat):
    W, S, E, N = bbox
    return W <= lon <= E and S <= lat <= N


def classify_station(row, scenes, chips, H, strict_ids):
    """-> dict(scene, km_chip, H_m, dz, status, reason). status 'primary' or 'out'; reason says why a station is not primary."""
    lon, lat, z = row["lon"], row["lat"], row["z"]
    inside = [s["id"] for s in scenes if in_bbox(s["bbox_lonlat"], lon, lat)]
    best, best_km = None, None
    for sid in inside:
        km = min(km_between(lat, lon, cy, cx) for cx, cy in chips[sid].values())
        if best_km is None or km < best_km:
            best, best_km = sid, km
    out = {"scene": best, "in_frames": inside, "km_chip": best_km, "H_m": None, "dz": None}
    if best is not None:
        out["H_m"] = height_at(H[best], next(s for s in scenes if s["id"] == best)["bbox_lonlat"], lon, lat)
        out["dz"] = out["H_m"] - z
    if row["station_id"] not in strict_ids:
        return {**out, "status": "out", "reason": "no strict pair (<= 25 km and within 300 m of a Tahoe resort's mid)"}
    if best is None:
        return {**out, "status": "out", "reason": "outside both scene frames"}
    if best_km > CAP_NEAR_KM:
        return {**out, "status": "out", "reason": f"{best_km:.1f} km from the nearest chip (> {CAP_NEAR_KM:.0f})"}
    if abs(out["dz"]) > H_DZ_MAX:
        return {**out, "status": "out", "reason": f"terrain cell {out['H_m']:.0f} m vs station {z:.0f} m (|dz| {abs(out['dz']):.0f} > {H_DZ_MAX:.0f})"}
    return {**out, "status": "primary", "reason": None}


def paired_days(fc, chip_ids, lead):
    """Dates on which every chip of the scene has a proxy sheet value and an NBM line at this lead (cf_veto is NaN without a line)."""
    g = fc[(fc.lead == lead) & fc.resort_id.isin(chip_ids) & fc.cf_veto.notna() & fc.sheet.notna()]
    n = g.groupby("local_date").resort_id.nunique()
    return set(n[n == len(chip_ids)].index)


def find_storms(day_max, day_has_ge4, truth_by_station, paired_lead1):
    """day_max: {date: max amt over the scene's held-out stations that day (cm)}; day_has_ge4: {date: bool};
    truth_by_station: {station: set(dates with truth)}. Storm = maximal run of consecutive dates with day_max >= 2.5 cm that
    contains a station-day >= 10 cm. -> list of dict(start, end, n_days, stations_usable, all_paired)."""
    dates = sorted(d for d, v in day_max.items() if v >= CM_1IN)
    runs, cur = [], []
    for d in dates:
        if cur and (d - cur[-1]).days == 1:
            cur.append(d)
        else:
            if cur:
                runs.append(cur)
            cur = [d]
    if cur:
        runs.append(cur)
    out = []
    for r in runs:
        if not any(day_has_ge4.get(d) for d in r):
            continue
        usable = sorted(s for s, ds in truth_by_station.items() if all(d in ds for d in r))
        out.append({"start": r[0].isoformat(), "end": r[-1].isoformat(), "n_days": len(r), "stations_usable": usable,
                    "all_paired": all(d in paired_lead1 for d in r)})
    return out


def verdict_from(e):
    if all(v["ok"] for v in e.values()):
        return "ENOUGH"
    return "NOT ENOUGH: " + ", ".join(f"{k} ({v['value']} vs need {v['need']})" for k, v in e.items() if not v["ok"])


# ============================================================ I/O
def scene_heights(scene, cfg, cache):
    """The scene's cached 3DEP grid (the release terrain-base asset <scene>-regional-H.npz, the same key check as regional_app.terrain_on_grid);
    if the cache is missing, regional_app.terrain_on_grid builds it from the network (needs rasterio)."""
    import regional_app as RA
    gw, gh = RA.grid_dims(cfg)[:2]
    f = Path(cache) / f"{scene['id']}-regional-H.npz" if cache else None
    if f is not None and f.exists():
        key = json.dumps({"v": 1, "bbox": scene["bbox_lonlat"], "g": [gw, gh]})
        with np.load(f, allow_pickle=False) as d:
            if str(d["key"]) == key:
                return d["H"].astype("float64"), f"cache {f.name}"
    return RA.terrain_on_grid(scene, gw, gh, cache, RA.dem_source(scene)), "built from 3DEP (no valid cache)"


def station_coords(con, base, ids):
    df = con.execute(f"""
      SELECT station_id, arg_max(lat, fetched_at) AS lat, arg_max(lon, fetched_at) AS lon, arg_max(value_text, fetched_at) AS name
      FROM {SL.src(base, 'snotel')} WHERE kind = 'mapping' AND resort_id IN {SL.lit(ids)} GROUP BY station_id""").df()
    return df.set_index("station_id")


def probe_nbm_sizes(cycles):
    """Measured size of NBM's 6 h ASNOW messages (12z core files f024..f090) from .idx files of a sample of cycles. Read-only; small GETs."""
    import nbm
    def one(arg):
        cyc, lead = arg
        key = f"blend.{cyc:%Y%m%d}/12/core/blend.t12z.core.f{lead:03d}.co.grib2"
        try:
            idx = nbm.parse_idx(nbm.http(f"{nbm.BUCKET_URL}/{key}.idx", retries=1, timeout=30).decode())
            r = nbm.pick(idx, "ASNOW", "surface", f"{lead - 6}-{lead} hour acc fcst")
            return (cyc.isoformat(), lead, None if r is None or r[1] is None else r[1] - r[0] + 1, None)
        except Exception as e:  # noqa: BLE001 - a probe: say what failed
            return (cyc.isoformat(), lead, None, str(e)[:120])
    jobs = [(c, l) for c in cycles for l in CORE_BLOCKS_LEADS]
    with ThreadPoolExecutor(8) as ex:
        res = list(ex.map(one, jobs))
    sizes = [r[2] for r in res if r[2]]
    errs = sorted({r[3] for r in res if r[3]})
    return {"requested": len(jobs), "found": len(sizes), "errors": errs[:5],
            "mean_bytes": float(np.mean(sizes)) if sizes else None, "min_bytes": min(sizes) if sizes else None,
            "max_bytes": max(sizes) if sizes else None,
            "per_cycle_bytes": {c.isoformat(): int(sum(r[2] for r in res if r[0] == c.isoformat() and r[2])) for c in cycles}}


def http_json(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": "tabulator-census/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, json.loads(r.read().decode())


def probe_cssl():
    """Is the CSSL Donner Summit daily series reachable from here? Metadata and a HEAD only; nothing is downloaded."""
    out = {"doi": DRYAD_DOI, "checks": []}
    def add(name, ok, note):
        out["checks"].append({"name": name, "ok": bool(ok), "note": note})
    try:
        st, js = http_json("https://datadryad.org/api/v2/datasets/" + urllib.request.quote(DRYAD_DOI, safe=""))
        add("Dryad dataset record", True, f"HTTP {st}: {js.get('title', '')[:110]!r}, {js.get('lastModificationDate') or js.get('publicationDate')}")
        href = ((js.get("_links") or {}).get("stash:version") or {}).get("href")
        if href:
            st, v = http_json("https://datadryad.org" + href + "/files")
            files = (v.get("_embedded") or {}).get("stash:files") or []
            names = [(f.get("path"), f.get("size")) for f in files]
            add("Dryad file list", bool(names), f"{len(names)} files: " + "; ".join(f"{n} ({s} B)" for n, s in names[:8]))
            out["files"] = names
    except Exception as e:  # noqa: BLE001
        add("Dryad API", False, str(e)[:160])
    for name, url in (("cssl.berkeley.edu", "https://cssl.berkeley.edu/"), ("wrcc.dri.edu", "https://wrcc.dri.edu/")):
        try:
            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "tabulator-census/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r:
                add(name, True, f"HTTP {r.status}")
        except Exception as e:  # noqa: BLE001
            add(name, False, str(e)[:120])
    out["reachable"] = any(c["ok"] and c["name"] == "Dryad file list" for c in out["checks"])
    return out


# ============================================================ census
def census(mode, args, out):
    import regional_app as RA
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    con, base = SL.connect(mode, args)
    cfgs = RA.load_scenes()
    scenes = [s for s in cfgs["scenes"] if s["region"] == "tahoe"]
    chips = {s["id"]: chip_lonlat(s, cfgs, RA.CELL) for s in scenes}
    cache = os.environ.get("DEM_CACHE")
    H, hsrc = {}, {}
    for s in scenes:
        H[s["id"]], hsrc[s["id"]] = scene_heights(s, cfgs, cache)
    log = [f"terrain: {hsrc}"]

    params = json.loads((ROOT / "public/blend.json").read_text())
    slr = json.loads((ROOT / "public/slr.json").read_text())
    meta = SL.resorts_meta()
    missing = [r for r in TAHOE if r not in meta]
    if missing:
        raise SystemExit(f"expected the 8 Tahoe resorts; missing {missing}")
    D = SH.load(con, base, list(TAHOE), leads=LEADS, nbm_where=NBM_WHERE)
    log += D["log"]
    print("loaded", flush=True)
    mp = D["map"]
    mp_near = mp.sort_values("km").drop_duplicates(["source", "station_id"]).reset_index(drop=True)
    z_fc = D["om"].groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan).to_dict()
    md = SH.om_model_days(D.pop("om"), meta)
    fc = SH.sheet_proxy(md, meta, params, slr, z_fc)
    del md
    if fc.empty:
        raise SystemExit("no proxy sheet days built: check the Previous Runs read")
    nbm_by_lead = SH.nbm_days_leads(D.pop("nbm"), meta, LEADS)
    fc = SH.add_counterfactuals(fc, nbm_by_lead)
    log.append(f"proxy sheet resort-days by lead: {fc.groupby('lead').size().to_dict()}; with an NBM line: "
               f"{fc[fc.nbm_line.notna()].groupby('lead').size().to_dict()}")
    print("proxy built", flush=True)

    sn = SL.snotel_days(D["snotel"], mp_near, meta, nbm_by_lead[1])
    sn_df, align, align_r = (sn if isinstance(sn, tuple) else (pd.DataFrame(), "n/a", {}))
    log.append(f"SNOTEL day alignment: {align} (gauge gain vs NBM day precip r: {align_r})")
    tday = SL.station_tday(D["temps"], mp_near, meta)
    st = SH.station_amounts(sn_df, tday) if len(sn_df) else pd.DataFrame(columns=["station_id", "local_date", "amt"])
    st = st[st.amt.notna()].copy()
    print("truth built", flush=True)

    strict = SH.make_pairs(mp, meta, STRICT_KM, STRICT_DZ)
    strict = strict[strict.source == "snotel"]
    strict_ids = set(strict.station_id)
    sc_tahoe = mp[mp.source == "snotel"].drop_duplicates("station_id")
    coords = station_coords(con, base, list(TAHOE))
    stations = []
    for _, r in sc_tahoe.iterrows():
        if r.station_id not in coords.index or not np.isfinite(coords.loc[r.station_id, "lon"]):
            stations.append({"station_id": r.station_id, "status": "out", "reason": "no coordinates in the archive mapping"})
            continue
        row = {"station_id": r.station_id, "lat": float(coords.loc[r.station_id, "lat"]), "lon": float(coords.loc[r.station_id, "lon"]),
               "z": float(mp[mp.station_id == r.station_id].z.iloc[0])}
        c = classify_station(row, scenes, chips, H, strict_ids)
        pr = strict[strict.station_id == r.station_id]
        stations.append({**row, "name": str(coords.loc[r.station_id, "name"]), **c,
                         "strict_resorts": sorted(pr.resort_id.unique()),
                         "loose_resorts": sorted(mp[(mp.station_id == r.station_id)].resort_id.unique())})
    sdf = pd.DataFrame(stations)

    # day inclusion per scene and lead
    paired = {s["id"]: {L: paired_days(fc, [c["id"] for c in s["chips"]], L) for L in LEADS} for s in scenes}
    for s in scenes:
        log.append(f"{s['id']}: dates in the paired sample (every chip has a sheet value and an NBM line) by lead: "
                   f"{ {L: len(paired[s['id']][L]) for L in LEADS} }")
    # winters as a check on how far the archive reaches
    dates_all = sorted(st.local_date.unique()) if len(st) else []
    log.append(f"truth dates {dates_all[0] if dates_all else None} .. {dates_all[-1] if dates_all else None}")

    result = {"scenes": {}, "stations": [], "log": log}
    all_primary_rows = []
    for s in scenes:
        sid = s["id"]
        prim = sdf[(sdf.get("scene") == sid) & (sdf.status == "primary")] if len(sdf) else sdf
        per_station = []
        truth_sets, day_max, day_ge4 = {}, {}, {}
        sd4_l1 = set(); sd4_any = set(); sd4_raw = set(); sd1_l1 = set(); sd8_l1 = set()
        for _, p in prim.iterrows():
            t = st[st.station_id == p.station_id]
            truth_sets[p.station_id] = set(t.local_date)
            raw4 = set(t[t.amt >= CM_4IN].local_date)
            l1 = paired[sid][1]
            any_l = paired[sid][1] | paired[sid][2] | paired[sid][3]
            for d, a in zip(t.local_date, t.amt):
                day_max[d] = max(day_max.get(d, 0.0), float(a))
                if a >= CM_4IN:
                    day_ge4[d] = True
            sd4_raw |= {(p.station_id, d) for d in raw4}
            sd4_l1 |= {(p.station_id, d) for d in raw4 if d in l1}
            sd4_any |= {(p.station_id, d) for d in raw4 if d in any_l}
            sd1_l1 |= {(p.station_id, d) for d in set(t[t.amt >= CM_1IN].local_date) if d in l1}
            sd8_l1 |= {(p.station_id, d) for d in set(t[t.amt >= 20.0].local_date) if d in l1}
            by_w = {}
            for d in raw4:
                by_w[winter_of(d)] = by_w.get(winter_of(d), 0) + 1
            per_station.append({"station_id": p.station_id, "name": p["name"], "km_chip": round(p.km_chip, 1), "dz_m": round(p.dz, 0),
                                "days_truth": len(t), "ge4_raw": len(raw4), "ge4_lead1": len({d for d in raw4 if d in l1}),
                                "ge4_by_winter_raw": by_w, "strict_resorts": p.strict_resorts})
        storms = find_storms(day_max, day_ge4, truth_sets, paired[sid][1])
        gate_storms = [x for x in storms if x["all_paired"] and len(x["stations_usable"]) >= MIN_E3_STATIONS]
        result["scenes"][sid] = {
            "chips": [c["id"] for c in s["chips"]],
            "held_out_stations": len(prim),
            "held_out_with_ge4": sum(1 for x in per_station if x["ge4_lead1"] >= 1),
            "held_out_far_ge3km": sum(1 for x in per_station if x["km_chip"] >= FAR_FROM_CHIP_KM and x["ge4_lead1"] >= 1),
            "stations": per_station,
            "station_dates_ge1_lead1": len(sd1_l1), "station_dates_ge4_lead1": len(sd4_l1), "station_dates_ge8_lead1": len(sd8_l1),
            "station_dates_ge4_any_lead": len(sd4_any), "station_dates_ge4_raw": len(sd4_raw),
            "storms": len(storms), "storms_all_dates_paired_lead1": sum(1 for x in storms if x["all_paired"]),
            "storms_ge5_stations_gate": len(gate_storms),
            "storms_max_usable_stations": max((len(x["stations_usable"]) for x in storms), default=0),
            "storm_list": storms,
            "paired_dates_by_lead": {L: len(paired[sid][L]) for L in LEADS}}
        all_primary_rows += [(sid, p) for p in per_station]
    result["stations"] = json.loads(sdf.drop(columns=[c for c in ("in_frames",) if c in sdf], errors="ignore").to_json(orient="records")) if len(sdf) else []

    S = result["scenes"]
    e1_n = sum(v["held_out_with_ge4"] for v in S.values())
    e1_far = sum(v["held_out_far_ge3km"] for v in S.values())
    e2 = sum(v["station_dates_ge4_any_lead"] for v in S.values())
    e3 = sum(v["storms_ge5_stations_gate"] for v in S.values())
    enough = {
        "E1": {"value": f"{e1_n} stations with >=1 day >=4 in, {e1_far} of them >=3 km from every chip", "need": f">={MIN_E1}, >={MIN_E1_FAR} far",
               "ok": e1_n >= MIN_E1 and e1_far >= MIN_E1_FAR},
        "E2": {"value": e2, "need": f">={MIN_E2}", "ok": e2 >= MIN_E2},
        "E3": {"value": e3, "need": f">={MIN_E3} storms with >={MIN_E3_STATIONS} stations", "ok": e3 >= MIN_E3},
        "E4": {"value": {k: v["held_out_stations"] for k, v in S.items()}, "need": f">={MIN_E4} per scene",
               "ok": all(v["held_out_stations"] >= MIN_E4 for v in S.values())}}
    result["enough"] = enough
    result["verdict"] = verdict_from(enough)
    result["per_scene_enough"] = {k: {"stations_ok": v["held_out_stations"] >= MIN_E4, "ge4_station_dates_lead1": v["station_dates_ge4_lead1"]}
                                  for k, v in S.items()}

    # NBM grid backfill sizing
    cyc = set()
    for s in scenes:
        for L in LEADS:
            cyc |= {d - timedelta(days=L) for d in paired[s["id"]][L]}
    cyc = sorted(cyc)
    (out / "backfill_cycles.txt").write_text("".join(f"{c:%Y%m%d}12\n" for c in cyc))
    print("BACKFILL CYCLES BEGIN " + str(len(cyc)))
    print("".join(f"CYC {c:%Y%m%d}12\n" for c in cyc), end="")
    print("BACKFILL CYCLES END", flush=True)
    result["backfill"] = {"cycles_needed": len(cyc), "first": cyc[0].isoformat() if cyc else None, "last": cyc[-1].isoformat() if cyc else None,
                          "blocks_per_cycle": len(CORE_BLOCKS_LEADS)}
    if cyc:
        pick = [cyc[int(round(i * (len(cyc) - 1) / max(PROBE_CYCLES - 1, 1)))] for i in range(min(PROBE_CYCLES, len(cyc)))]
        pick = [datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) for d in sorted(set(pick))]
        try:
            pr = probe_nbm_sizes(pick)
        except Exception as e:  # noqa: BLE001
            pr = {"error": str(e)[:200]}
        result["backfill"]["size_probe"] = pr
        if pr.get("mean_bytes"):
            n_msg = len(cyc) * len(CORE_BLOCKS_LEADS)
            result["backfill"]["messages"] = n_msg
            result["backfill"]["transfer_gb_est"] = round(n_msg * pr["mean_bytes"] / 1e9, 2)
            result["backfill"]["transfer_gb_range"] = [round(n_msg * pr["min_bytes"] / 1e9, 2), round(n_msg * pr["max_bytes"] / 1e9, 2)]
            W = min(x["bbox_lonlat"][0] for x in scenes) - 0.16 - 0.2
            S_ = min(x["bbox_lonlat"][1] for x in scenes) - 0.12 - 0.15
            E = max(x["bbox_lonlat"][2] for x in scenes) + 0.16 + 0.2
            N = max(x["bbox_lonlat"][3] for x in scenes) + 0.12 + 0.15
            nx = (E - W) * 111.32 * math.cos(math.radians((S_ + N) / 2)) / 2.539
            ny = (N - S_) * 110.57 / 2.539
            raw = len(CORE_BLOCKS_LEADS) * nx * ny * 4
            result["backfill"]["box"] = [round(W, 3), round(S_, 3), round(E, 3), round(N, 3)]
            result["backfill"]["cells"] = [int(nx), int(ny)]
            result["backfill"]["stored_mb_est"] = round(len(cyc) * raw / 1e6, 1)   # float32, uncompressed; the npz will be smaller
    result["cssl"] = probe_cssl()

    md_txt = render(result)
    if any(p in md_txt.lower() or p in json.dumps(result).lower() for p in SH.PAID):
        raise SystemExit("output names a paid source; refusing to write it")
    (out / "census.json").write_text(json.dumps(result, indent=1, default=str))
    (out / "census.md").write_text(md_txt)
    print(md_txt, flush=True)
    return result


def render(r):
    L = ["# Tahoe map gate: census (read-only)", "", f"Verdict: **{r['verdict']}**", "", "## Per scene (held-out = strict-paired, in frame, <= 25 km of a chip, |H - z| <= 150 m)", "",
         "| scene | held-out stations | with >=1 day >=4 in | station-dates >=4 in at lead 1 | any lead 1-3 | raw (truth only) | >=1 in / >=8 in at lead 1 | storms (all dates paired / >=5 stations) |",
         "|---|---|---|---|---|---|---|---|"]
    for k, v in r["scenes"].items():
        L.append(f"| {k} | {v['held_out_stations']} | {v['held_out_with_ge4']} | {v['station_dates_ge4_lead1']} | {v['station_dates_ge4_any_lead']} | "
                 f"{v['station_dates_ge4_raw']} | {v['station_dates_ge1_lead1']} / {v['station_dates_ge8_lead1']} | "
                 f"{v['storms']} ({v['storms_all_dates_paired_lead1']} / {v['storms_ge5_stations_gate']}; most usable stations in one storm: {v['storms_max_usable_stations']}) |")
    L += ["", "## Gate minimums", "", "| test | value | need | ok |", "|---|---|---|---|"]
    for k, v in r["enough"].items():
        L.append(f"| {k} | {v['value']} | {v['need']} | {'yes' if v['ok'] else 'NO'} |")
    L += ["", "## Held-out stations", "", "| scene | station | km to chip | dz m | days with truth | >=4 in raw | >=4 in lead 1 | strict pair |", "|---|---|---|---|---|---|---|---|"]
    for k, v in r["scenes"].items():
        for x in v["stations"]:
            L.append(f"| {k} | {x['name']} ({x['station_id']}) | {x['km_chip']} | {x['dz_m']:.0f} | {x['days_truth']} | {x['ge4_raw']} | {x['ge4_lead1']} | {', '.join(x['strict_resorts'])} |")
    L += ["", "## Every archived Tahoe SNOTEL station (secondary set) and why it is in or out", "", "| station | scene | status | reason |", "|---|---|---|---|"]
    for x in r["stations"]:
        L.append(f"| {x.get('name', '')} ({x['station_id']}) | {x.get('scene')} | {x['status']} | {x.get('reason') or ''} |")
    b = r["backfill"]
    L += ["", "## NBM grid backfill sizing (estimate; nothing run)", "", json.dumps(b, indent=1, default=str), "", "## CSSL Donner Summit series", ""]
    for c in r["cssl"]["checks"]:
        L.append(f"- {c['name']}: {'reachable' if c['ok'] else 'NOT reachable'} ({c['note']})")
    L += ["", "## Log", ""] + [f"- {x}" for x in r["log"]]
    return "\n".join(L) + "\n"


def main(argv):
    if len(argv) < 2 or argv[1] not in ("census", "hindcast", "score"):
        raise SystemExit(__doc__)
    if argv[1] != "census":
        raise SystemExit(f"{argv[1]} is not built: only the read-only census was approved (2026-12-12)")
    mode = argv[2]
    if mode == "r2":
        return census("r2", argv[3:5], argv[5])
    if mode == "local":
        return census("local", argv[3:4], argv[4])
    raise SystemExit("mode must be r2 or local")


if __name__ == "__main__":
    main(sys.argv)
