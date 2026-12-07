#!/usr/bin/env python3
"""Canada dry run of the regional map (plan-regional-multiregion-2026-12-06, step 5.1). Report only: nothing is published.

    python3 scripts/maps/regional_dryrun.py <blend_proxy_days.csv> <outDir> [--max-days N] [--scenes coast,rockies,...]
    python3 scripts/maps/regional_dryrun.py --selftest

For hypothetical Canadian scenes, for each past local day with snow, build the map's field the way regional_app.build_scene
does (same NBM fetch rule, same terrain step terrain_pilot.per_day_snow, same anchor.height_profile, same pack / unpack and
field_window twin) and record whether the app would HIDE it, and why. Differences from the live build, all stated:
  - NBM: the 12z cycle of the UTC date before the local day (lead ~20-44 h) instead of the newest run; one-day windows.
  - Amounts: the "blend" is a proxy rebuilt from Open-Meteo Previous Runs day 1 (ECMWF, GFS, GEM equal-weight water and
    precipitation-weighted temperature, the sheet's ratio rule: scripts/verify/snow_level_check.py blend_proxy_days.csv), not
    blend-v1 with its region factors. The anchor is close to scale-free in the amount (the scale a ~ ratio(mid) / ratio(H_chip)
    / rho at the chip), so this matters mostly through which days count as snowy and through t (the height profile).
  - Terrain: Copernicus GLO-30 (regional_app.dem_source), frames sized so the chips fit the safe area (reported in km).
  - Chip dots: at the resort's point, snapped within SNAP_M to the fine cell closest to the blend's height (the pilot's rule).
  - The sheet-vs-map day match (max(3 cm, 30 %)) is a freshness check between two runs; in a replay the sheet IS the map's
    input, so it always holds here. Reported instead: how often NBM's own (un-anchored) field at the chip agrees with the
    blend proxy within max(3 cm, 30 %): what the map would show if it used NBM's amounts.

GATE (plan step 5, written 2026-12-06): a scene passes if it would be hidden on < 20 % of snowy days. Snowy day = the scene's
snowiest chip has >= 2 in (the scale test's floor, RANGE_FLOOR_IN) in the proxy; also reported for >= 4 in (MIN_PEAK_IN, the
days a map would actually be shown). A day the build refuses (NBM grid gap, missing values) counts as hidden.
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import regional_app as R  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
CM_PER_IN = 2.54
SNOWY_IN, SHOWN_IN = 2.0, 4.0
GATE_HIDDEN = 0.20
SNAP_M = 1500.0
MARGIN_CSS = 24.0
MATCH_ABS_CM, MATCH_REL = 3.0, 0.3
SCENES = {
    "coast": ("whistler", "cypress"),
    "rockies": ("sunshine", "norquay", "lake-louise"),
    "kootenays": ("whitewater", "red-mountain"),
}


# ============================================================ geometry (no network)
def frame_for(points, cfg):
    """points [(lat, lon)] → (bbox_lonlat, frame_m, dot_css list) with the dots inside the safe area less MARGIN_CSS.
    Local equirectangular metres around the points' centre; css px are square."""
    W, H = cfg["css"]
    sx, sy = cfg["safe_css"]["x"], cfg["safe_css"]["y"]
    lat0 = sum(p[0] for p in points) / len(points)
    kx, ky = 111320.0 * math.cos(math.radians(lat0)), 111320.0
    xs = [p[1] * kx for p in points]
    ys = [p[0] * ky for p in points]
    span_x, span_y = max(xs) - min(xs), max(ys) - min(ys)
    m_per_css = max(span_x / (sx[1] - sx[0] - 2 * MARGIN_CSS), span_y / (sy[1] - sy[0] - 2 * MARGIN_CSS), 1.0)
    cx_css, cy_css = (sx[0] + sx[1]) / 2, (sy[0] + sy[1]) / 2
    cx_m, cy_m = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    left_m, top_m = cx_m - cx_css * m_per_css, cy_m + cy_css * m_per_css
    Wm, Hm = W * m_per_css, H * m_per_css
    bbox = [left_m / kx, (top_m - Hm) / ky, (left_m + Wm) / kx, top_m / ky]
    dots = [[(x - left_m) / m_per_css, (top_m - y) / m_per_css] for x, y in zip(xs, ys)]
    return [round(v, 6) for v in bbox], [round(Wm, 1), round(Hm, 1)], dots


def snap(H_m, i, j, z_target, cell_m, radius_m=SNAP_M):
    """The fine cell within radius_m of (i, j) whose height is closest to z_target (ties: the nearer)."""
    r = int(radius_m // cell_m)
    gh, gw = H_m.shape
    best, bd = (i, j), (abs(H_m[i, j] - z_target), 0.0)
    for di in range(-r, r + 1):
        for dj in range(-r, r + 1):
            ii, jj = i + di, j + dj
            if 0 <= ii < gh and 0 <= jj < gw and math.hypot(di, dj) * cell_m <= radius_m:
                k = (abs(H_m[ii, jj] - z_target), math.hypot(di, dj))
                if k < bd:
                    best, bd = (ii, jj), k
    return best


def day_matches(s, m):
    return abs(s - m) <= max(MATCH_ABS_CM, MATCH_REL * max(s, m))


# ============================================================ NBM history
class NbmHistory:
    """6 h ASNOW blocks of one cycle, by end-lead, decoded once (the national field) and kept for the current cycle only."""

    def __init__(self):
        sys.path.insert(0, str(ROOT / "scripts" / "archive"))
        import nbm
        self.nbm = nbm
        self.cycle, self.leads, self.vals = None, None, {}
        self.lat = self.lon = None
        self.bytes = 0

    def blocks(self, cycle, need):
        import eccodes
        from regional_eps import natural_order
        if cycle != self.cycle:
            self.cycle, self.vals = cycle, {}
            self.leads = self.nbm.list_leads(cycle)
        out = []
        for l in need:
            if l not in self.vals:
                if l not in self.leads:
                    raise SystemExit(f"NBM {cycle:%Y-%m-%d %HZ}: f{l:03d} not in the bucket")
                key = self.leads[l]
                idx = self.nbm.parse_idx(self.nbm.http(f"{self.nbm.BUCKET_URL}/{key}.idx").decode())
                rng = self.nbm.pick(idx, "ASNOW", "surface", f"{l - 6}-{l} hour acc fcst")
                if rng is None:
                    raise SystemExit(f"NBM {cycle:%Y-%m-%d %HZ} f{l:03d}: no 6 h ASNOW in the .idx")
                raw = self.nbm.http(f"{self.nbm.BUCKET_URL}/{key}", headers={"Range": f"bytes={rng[0]}-{rng[1]}"})
                self.bytes += len(raw)
                gid = eccodes.codes_new_from_message(raw)
                v = np.asarray(natural_order(gid, eccodes.codes_get_values(gid)), dtype="float64")
                miss = eccodes.codes_get(gid, "missingValue")
                if self.lat is None:
                    self.lat = np.asarray(eccodes.codes_get_array(gid, "latitudes"))
                    lon = np.asarray(eccodes.codes_get_array(gid, "longitudes"))
                    self.lon = np.where(lon > 180, lon - 360, lon)
                eccodes.codes_release(gid)
                v[v == miss] = np.nan
                self.vals[l] = v
            out.append((l, self.vals[l]))
        return out


# ============================================================ one scene-day (mirrors regional_app.build_scene)
def build_day(scene, cfg, H_m, ctx, day, proxy, slr, nbm_hist, tz):
    """→ dict(hidden=reason or None, scales, chip_in, nbm_chip_cm, blend_cm, ...)."""
    import anchor as AN
    import sketch as sk
    import terrain_pilot as tp
    from scipy.ndimage import gaussian_filter
    gw, gh, cw, ch = R.grid_dims(cfg)
    W_, S_, E_, N_ = scene["bbox_lonlat"]
    cell_m = scene["frame_m"][0] / gw
    H_kft = H_m * R.FT / 1000.0
    start, end = AN.window_utc([day], tz)
    d0 = date.fromisoformat(day)
    cycle = datetime(d0.year, d0.month, d0.day, 12, tzinfo=timezone.utc) - timedelta(days=1)
    blocks = nbm_hist.blocks(cycle, AN.nbm_leads(cycle, start, end))
    lat, lon = nbm_hist.lat, nbm_hist.lon
    wide = ctx["wide"]
    tp.set_box(wide, 1400)
    to_in = sk.nbm_interp(lat, lon)
    info = {}
    _s, info, parts = tp.per_day_snow({"A": AN, "dates": [day], "tz": tz}, cycle, lat, lon, blocks, to_in, ctx["dem_w"], wide, info)
    render_w, render_h = gw * R.CELL, gh * R.CELL
    cxs, cys = (np.arange(cw) + 0.5) * R.CCELL, (np.arange(ch) + 0.5) * R.CCELL
    q = np.stack(np.meshgrid(N_ - cys / render_h * (N_ - S_), W_ + cxs / render_w * (E_ - W_), indexing="ij"), -1)
    Ad = [f(q) for f in parts["A"]]
    Gd = [f(q) for f in parts["G"]]
    resorts, blend = [], {"resorts": {}}
    for c, (i, jx), z_m in zip(scene["chips"], ctx["cells"], ctx["z_m"]):
        rid = c["id"]
        p = proxy[(rid, day)]
        blend["resorts"][rid] = {"days": [{"date": day, "snow": p["snow"], "water": p["water"], "t": p["t"], "lead": 1}]}
        hs_m = AN.profile_heights(float(H_m.min()), float(H_m.max()), z_m)
        prof = AN.height_profile(blend, rid, [day], slr, z_m, hs_m)
        hs_kft = [round(h * R.FT / 1000.0, 6) for h in hs_m]
        la, lo = c["latlon"]
        pt = np.array([[la, lo]])
        resorts.append({"id": rid, "name": rid, "chip": [i, jx], "z_kft": round(z_m * R.FT / 1000.0, 6),
                        "chip_z_kft": round(float(H_kft[i, jx]), 4),
                        "ref_a": [round(float(f(pt)[0]), 6) for f in parts["A"]], "ref_g": [round(float(f(pt)[0]), 6) for f in parts["G"]],
                        "prof": {"z_kft": hs_kft, "cm": {day: [round(float(v), 4) for v in prof[day]]}}, "day_cm": [float(p["snow"])]})
    gp, dp, L = R.make_index(H_kft, Ad, Gd, resorts, [day], scene, cell_m, {"tz": tz, "nbm_cycle": cycle.isoformat()})
    import live_grid as LG
    H, _m, A, G = LG.unpack(gp, dp, L, 1)
    tot = [r["day_cm"][0] / CM_PER_IN for r in resorts]
    f = R.field_window(H, A, G, L, 0, 0, tot)
    NF = np.maximum(0.0, R.bilinear_up(A[0], L["gw"], L["gh"], L["cell"], L["ccell"]) + R.bilinear_up(G[0], L["gw"], L["gh"], L["cell"], L["ccell"]) * H)
    Nf = gaussian_filter(NF, L["sigma"], mode="reflect", truncate=4.0)
    nbm_chip_cm = [float(Nf[tuple(r["chip"])]) * CM_PER_IN for r in resorts]
    out = {"day": day, "cycle": cycle.isoformat(), "blend_cm": [r["day_cm"][0] for r in resorts], "nbm_chip_cm": [round(v, 2) for v in nbm_chip_cm],
           "flat": bool(info.get("flat_days")), "hidden": f.get("hidden")}
    if "a" in f:
        out["scales"] = [round(float(v), 3) for v in f["a"]]
    return out


def run(proxy_csv, out_dir, max_days=None, only=None):
    import pandas as pd
    import terrain_pilot as tp
    import sketch as sk
    cfg = R.load_scenes()
    rs = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
    slr = json.loads((ROOT / "public/slr.json").read_text())
    px = pd.read_csv(proxy_csv)
    proxy = {(r.resort_id, r.date): {"snow": float(r.snow), "water": float(r.water), "t": float(r.t)} for r in px.itertuples()}
    zfc = px.groupby("resort_id")["z_fc"].median().to_dict()
    mid = json.loads((ROOT / "src/data/sf-elevations.json").read_text())
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cache = os.environ.get("DEM_CACHE")
    nbm_hist = NbmHistory()
    t0 = time.time()
    scenes, ctxs, days_by = [], {}, {}
    for sid, ids in SCENES.items():
        if only and sid not in only:
            continue
        pts = [tuple(rs[i]["latlon"]) for i in ids]
        bbox, frame_m, dots = frame_for(pts, cfg)
        scene = {"id": f"dry-{sid}", "region": sid, "bbox_lonlat": bbox, "frame_m": frame_m, "relief": None,
                 "chips": [{"id": i, "name": rs[i]["name"], "dot_css": d, "latlon": rs[i]["latlon"]} for i, d in zip(ids, dots)]}
        tzs = {rs[i]["tz"] for i in ids}
        if len(tzs) != 1:
            raise SystemExit(f"{sid}: resorts in more than one time zone {tzs}")
        gw, gh, cw, ch = R.grid_dims(cfg)
        meta = {i: rs[i] for i in ids}
        src = R.dem_source(scene, meta)
        H_m = R.terrain_on_grid(scene, gw, gh, cache, src)
        cell_m = frame_m[0] / gw
        cells, zs = [], []
        for c in scene["chips"]:
            i = int(c["dot_css"][1] * cfg["dpr"] // R.CELL)
            j = int(c["dot_css"][0] * cfg["dpr"] // R.CELL)
            z = float(zfc.get(c["id"]) or mid[c["id"]])
            cells.append(snap(H_m, i, j, z, cell_m))
            zs.append(z)
        W_, S_, E_, N_ = bbox
        wide = (W_ - 0.16, S_ - 0.12, E_ + 0.16, N_ + 0.12)
        tp.set_box(wide, 1400)
        dem_w = tp.dem_wide(wide, sk.W_PX, sk.H_PX, rid=f"{scene['id']}-regional")
        ctxs[sid] = {"scene": scene, "H": H_m, "cells": cells, "z_m": zs, "wide": wide, "dem_w": dem_w, "tz": tzs.pop(), "dem": src,
                     "frame_km": [round(frame_m[0] / 1000, 1), round(frame_m[1] / 1000, 1)],
                     "chip_heights_m": [round(float(H_m[c]), 0) for c in cells], "blend_heights_m": zs}
        dates = sorted({d for (r, d) in proxy if r == ids[0]})
        snowy = [d for d in dates if all((i, d) in proxy for i in ids) and max(proxy[(i, d)]["snow"] for i in ids) / CM_PER_IN >= SNOWY_IN]
        days_by[sid] = snowy
        scenes.append(sid)
        print(f"{sid}: frame {ctxs[sid]['frame_km']} km, DEM {src}, chips at {ctxs[sid]['chip_heights_m']} m (blend {zs}), "
              f"{len(snowy)} snowy days", flush=True)
    all_days = sorted(set(sum(days_by.values(), [])))
    if max_days and len(all_days) > max_days:
        step = len(all_days) / max_days                      # spread evenly over both winters, not the first N
        all_days = [all_days[int(k * step)] for k in range(max_days)]
    results = {s: [] for s in scenes}
    for n, day in enumerate(all_days):
        for sid in scenes:
            if day not in days_by[sid]:
                continue
            c = ctxs[sid]
            try:
                r = build_day(c["scene"], cfg, c["H"], c, day, proxy, slr, nbm_hist, c["tz"])
            except SystemExit as e:
                r = {"day": day, "hidden": f"build refused: {e.code}", "blend_cm": [proxy[(ch["id"], day)]["snow"] for ch in c["scene"]["chips"]]}
            except Exception as e:  # noqa: BLE001 - a crash is a finding here, recorded and counted loudly
                r = {"day": day, "hidden": f"build crashed: {type(e).__name__}: {str(e)[:160]}", "blend_cm": [proxy[(ch["id"], day)]["snow"] for ch in c["scene"]["chips"]]}
            results[sid].append(r)
        if n % 10 == 0:
            print(f"  {n + 1}/{len(all_days)} days, {nbm_hist.bytes / 1e6:.0f} MB NBM, {time.time() - t0:.0f} s", flush=True)
    summary = {}
    for sid in scenes:
        rows = results[sid]
        def rate(rs_):
            return (sum(1 for r in rs_ if r.get("hidden")) / len(rs_)) if rs_ else float("nan")
        shown = [r for r in rows if max(r["blend_cm"]) / CM_PER_IN >= SHOWN_IN]
        reasons = {}
        for r in rows:
            if r.get("hidden"):
                k = r["hidden"].split(":")[0] if not r["hidden"].startswith("scales") else "scale outside 0.5-2"
                reasons[k] = reasons.get(k, 0) + 1
        sc = [v for r in rows if "scales" in r for v, b in zip(r["scales"], r["blend_cm"]) if b > 0]
        agree = [day_matches(b, nb) for r in rows if "nbm_chip_cm" in r for b, nb in zip(r["blend_cm"], r["nbm_chip_cm"]) if b > 0]
        ratio = [nb / b for r in rows if "nbm_chip_cm" in r for b, nb in zip(r["blend_cm"], r["nbm_chip_cm"]) if b >= 2.5]
        hid = rate(rows)
        summary[sid] = {
            "frame_km": ctxs[sid]["frame_km"], "fits_100km_rule": ctxs[sid]["frame_km"][1] <= 100.0, "dem": ctxs[sid]["dem"],
            "chip_heights_m": ctxs[sid]["chip_heights_m"], "blend_heights_m": ctxs[sid]["blend_heights_m"],
            "snowy_days": len(rows), "hidden_share": hid, "days_ge_4in": len(shown), "hidden_share_ge_4in": rate(shown),
            "reasons": reasons, "flat_days": sum(1 for r in rows if r.get("flat")),
            "scale_p5_p50_p95": [float(np.percentile(sc, p)) for p in (5, 50, 95)] if sc else None,
            "nbm_vs_blend_day_agree_share": (sum(agree) / len(agree)) if agree else None,
            "nbm_over_blend_median": float(np.median(ratio)) if ratio else None,
            "verdict": ("NOT ENOUGH DATA" if len(rows) < 20 else ("PASS" if hid < GATE_HIDDEN else "FAIL")),
        }
    (out_dir / "regional_dryrun.json").write_text(json.dumps({"summary": summary, "days": results}, indent=1, default=str))
    L = ["# Regional map dry run, Canadian scenes (plan step 5.1)", "",
         f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%M}Z. NBM 12z day-before cycles, one-day windows, blend proxy (Open-Meteo "
         f"day 1). Gate: hidden < {GATE_HIDDEN:.0%} of snowy days (snowiest chip >= {SNOWY_IN:g} in). NBM read: {nbm_hist.bytes / 1e6:.0f} MB, "
         f"{time.time() - t0:.0f} s.", "",
         "| scene | frame km (w x h) | <=100 km | snowy days | hidden | days >= 4 in | hidden (>= 4 in) | reasons | scale p5/p50/p95 | NBM-at-chip within max(3 cm,30%) of blend | NBM / blend median | verdict |",
         "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for sid, s in summary.items():
        sc = s["scale_p5_p50_p95"]
        ag = s["nbm_vs_blend_day_agree_share"]
        agree_txt = f"{ag:.0%}" if ag is not None else "—"
        L.append(f"| {sid} | {s['frame_km'][0]} x {s['frame_km'][1]} | {'yes' if s['fits_100km_rule'] else 'NO'} | {s['snowy_days']} | "
                 f"{s['hidden_share']:.0%} | {s['days_ge_4in']} | {s['hidden_share_ge_4in']:.0%} | {s['reasons'] or '—'} | "
                 f"{'/'.join(f'{v:.2f}' for v in sc) if sc else '—'} | "
                 f"{agree_txt} | "
                 f"{s['nbm_over_blend_median'] if s['nbm_over_blend_median'] is None else round(s['nbm_over_blend_median'], 2)} | {s['verdict']} |")
    (out_dir / "regional_dryrun.md").write_text("\n".join(L) + "\n")
    print("\n".join(L))
    return summary


# ============================================================ self test (no network)
def selftest():
    cfg = R.load_scenes()
    rs = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
    pts = [tuple(rs[i]["latlon"]) for i in SCENES["coast"]]
    bbox, frame_m, dots = frame_for(pts, cfg)
    sx, sy = cfg["safe_css"]["x"], cfg["safe_css"]["y"]
    for d in dots:
        assert sx[0] + MARGIN_CSS - 1e-6 <= d[0] <= sx[1] - MARGIN_CSS + 1e-6 and sy[0] + MARGIN_CSS - 1e-6 <= d[1] <= sy[1] - MARGIN_CSS + 1e-6, dots
    assert abs(frame_m[0] / frame_m[1] - cfg["css"][0] / cfg["css"][1]) < 1e-3
    # the dots map back to the resorts
    for (la, lo), (x, y) in zip(pts, dots):
        assert abs(bbox[3] - y / cfg["css"][1] * (bbox[3] - bbox[1]) - la) < 1e-3 and abs(bbox[0] + x / cfg["css"][0] * (bbox[2] - bbox[0]) - lo) < 1e-3
    print(f"coast frame {frame_m[0] / 1000:.1f} x {frame_m[1] / 1000:.1f} km")
    H = np.arange(100, dtype=float).reshape(10, 10) * 10
    assert snap(H, 5, 5, 432.0, 100.0, 300.0) == (4, 3)      # 430 m, within 3 cells
    assert snap(H, 5, 5, 550.0, 100.0, 50.0) == (5, 5)
    assert day_matches(10, 12.9) and day_matches(10, 14.2) and not day_matches(10, 14.5) and day_matches(1, 3.9) and not day_matches(1, 4.1)
    print("regional_dryrun selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--selftest"]:
        selftest()
        sys.exit(0)
    args = sys.argv[1:]
    md = None
    only = None
    if "--max-days" in args:
        md = int(args[args.index("--max-days") + 1])
    if "--scenes" in args:
        only = set(args[args.index("--scenes") + 1].split(","))
    run(args[0], args[1], md, only)
