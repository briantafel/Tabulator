#!/usr/bin/env python3
"""Retrospective extractor for the terrain-downscale-vs-SNOTEL gates (claude/downscale-gates-2026-12-01.md, dsg-1).

    downscale_extract.py OUT --start 2025-12-01 --end 2026-03-31 [--hour 12] [--bin 24] [--stride 1] [--max-cycles N]
                         [--gate] [--no-score] [--no-parity]

Gridded NBM (NOAA open bucket) -> station values through scripts/maps/downscale_points.py, which calls the map's own
terrain_pilot.per_day_snow (sketch.downscale_parts inside) -- nothing is reimplemented here. Truth: NRCS AWDB daily WTEQ
(and TMAX for the melt QC), dSWE(D) = WTEQ(D+1 00 LST) - WTEQ(D 00 LST) for the local day D = the 06Z-06Z NBM window.
Lead: the 06Z-06Z window whose end lies in [bin, bin + 24) h after the cycle: 12z cycle, bin 24 -> the window ending 42 h out
(the gates' 24-48 h bin); 00z -> 30 h. --bin 48 / 72 give the other two bins.

Writes to OUT: station_days.csv (the scorer's input plus extra columns for people), cycles.json (which cycles were present,
gaps), parity.json (G0 parity cases), g0.json, accumulation.json (discordant pairs as the days go by), score.json (scorer
output), timing.json. G0 fails -> exit 1, no score is produced. --gate: first few cycles only, to check wiring and time it.
"""
from __future__ import annotations

import csv
import json
import math
import sys
import time
import urllib.parse
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "maps"))
sys.path.insert(0, str(HERE))
import downscale_points as D  # noqa: E402



def lead_for(hour: int, bin_lo: int) -> int:
    """End lead (h) of the 06Z-06Z window that falls in [bin_lo, bin_lo + 24): 12z -> 42 / 66 / 90, 00z -> 30 / 54 / 78."""
    e = bin_lo + ((6 - hour - bin_lo) % 24)
    return e


FIELDS = ["station", "elev_ft", "date", "cycle", "lead_h", "nbm_version", "obs_mm", "cell_mm", "ds_mm", "paid",
          "cell_asnow_in", "ds_asnow_in", "base_in", "grad_in_per_kft", "zbar_ft", "no_pattern", "flat_day",
          "wteq0_mm", "wteq1_mm", "dswe_mm", "tmax_c", "qc", "cycle_utc"]


class Fail(SystemExit):
    pass


# ------------------------------------------------------------------ truth
def awdb_daily(triplets, begin: date, end: date):
    """{triplet: {"WTEQ": {date: mm}, "TMAX": {date: C}}} from the AWDB REST API; units checked, an unknown unit is loud."""
    import nbm
    out = {t: {"WTEQ": {}, "TMAX": {}} for t in triplets}
    for i in range(0, len(triplets), 20):
        q = urllib.parse.urlencode({"stationTriplets": ",".join(triplets[i:i + 20]), "duration": "DAILY", "elements": "WTEQ,TMAX",
                                    "beginDate": begin.isoformat(), "endDate": end.isoformat()})
        js = json.loads(nbm.http(f"{D.AWDB}/data?{q}", timeout=120).decode())
        if not isinstance(js, list):
            raise Fail(f"AWDB data: unexpected reply {str(js)[:200]}")
        for st in js:
            tri = st.get("stationTriplet")
            if tri not in out:
                continue
            for el in st.get("data") or []:
                se = el.get("stationElement") or {}
                code, unit = se.get("elementCode"), str(se.get("storedUnitCode") or se.get("unitCode") or "").lower()
                if code not in ("WTEQ", "TMAX"):
                    continue
                for v in el.get("values") or []:
                    x = v.get("value")
                    if x is None or not isinstance(x, (int, float)) or not math.isfinite(x):
                        continue
                    d = date.fromisoformat(str(v["date"])[:10])
                    if code == "WTEQ":
                        if unit not in ("in", "mm"):
                            raise Fail(f"WTEQ in unit {unit!r}")
                        out[tri]["WTEQ"][d] = x * 25.4 if unit == "in" else x
                    else:
                        if unit not in ("degf", "degc"):
                            raise Fail(f"TMAX in unit {unit!r}")
                        out[tri]["TMAX"][d] = (x - 32) * 5 / 9 if unit == "degf" else x
    return out


def qc(wt, tx, d: date):
    """(obs_mm or None, reason, wteq0, wteq1, dswe, tmax) by the pre-registered rules (gates json truth.qc_drop...)."""
    w0, w1 = wt.get(d), wt.get(d + timedelta(days=1))
    t = tx.get(d)
    if w0 is None or w1 is None:
        return None, "wteq_missing", w0, w1, None, t
    ds = w1 - w0
    if ds < -5.0:
        return None, "dswe_below_-5mm", w0, w1, ds, t
    if ds > 125.0:
        return None, "dswe_above_125mm", w0, w1, ds, t
    if t is not None and t > 4.0:
        return None, "tmax_above_4C", w0, w1, ds, t
    return max(0.0, ds), ("ok" if t is not None else "ok_tmax_missing"), w0, w1, ds, t


# ------------------------------------------------------------------ parity (G0)
def production_box(lat_c, lon_c):
    """terrain_pilot.build_snow's wide box for a typical resort frame (crop about +-4 km, then +-0.16 deg lon, +-0.12 deg lat), 1400 px."""
    half_lat = 4.0 / 111.32
    half_lon = 4.0 / (111.32 * math.cos(math.radians(lat_c)))
    return (lon_c - half_lon - 0.16, lat_c - half_lat - 0.12, lon_c + half_lon + 0.16, lat_c + half_lat + 0.12)


def parity_case(cfg, st, cycle, crop, tol, blocks):
    """The same cycle and station, computed in the map's own production geometry (a resort-centred box at 1400 px)
    instead of the Wasatch-wide box: the two ASNOW_ds values must agree to `tol` inches."""
    fetched = D.fetch_cycle(cycle, blocks, crop)
    resort = D.resort_record(st["resort"]) if st.get("resort") else None
    la, lo = (resort.get("nws") or resort["latlon"]) if resort else (st["lat"], st["lon"])
    out = {"station": st["triplet"], "cycle": cycle.isoformat()}
    vals = {}
    for name, (box, px) in {"extract_box": (cfg["box"], cfg["px"]), "production_box": (production_box(la, lo), 1400)}.items():
        geo = D.Geometry(box, px, fetched["lat"], fetched["lon"])
        r = D.cycle_records(dict(cfg, stations=[st]), geo, cycle, fetched, None, {})[0]
        vals[name] = [d for d in r["days"] if d["complete"]][0]
        out[name] = {"box": [round(x, 4) for x in box], "px": px, "asnow_ds_in": vals[name]["asnow_ds_in"], "base_in": vals[name]["base_in"],
                     "grad_in_per_kft": vals[name]["grad_in_per_kft"], "zbar_ft": vals[name]["zbar_ft"]}
    out["abs_diff_in"] = round(abs(vals["extract_box"]["asnow_ds_in"] - vals["production_box"]["asnow_ds_in"]), 4)
    out["tolerance_in"] = tol
    out["pass"] = out["abs_diff_in"] <= tol
    return out


# ------------------------------------------------------------------ main
def main() -> int:
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        return 2
    arg = lambda k, d=None: a[a.index(k) + 1] if k in a else d  # noqa: E731
    out = Path(a[0])
    out.mkdir(parents=True, exist_ok=True)
    start, end = date.fromisoformat(arg("--start")), date.fromisoformat(arg("--end"))
    hour, stride, maxc = int(arg("--hour", 12)), int(arg("--stride", 1)), int(arg("--max-cycles", 0))
    bin_lo = int(arg("--bin", 24))
    if bin_lo not in (24, 48, 72) or hour not in (0, 12):
        raise Fail("--bin must be 24, 48 or 72 and --hour 0 or 12 (the gates' cycles and lead bins)")
    LEAD_H = float(lead_for(hour, bin_lo))
    LEAD_BLOCKS = [int(LEAD_H) - 18, int(LEAD_H) - 12, int(LEAD_H) - 6, int(LEAD_H)]
    gate = "--gate" in a
    gates = json.loads(D.GATES.read_text())
    G0 = gates["gates"]["G0_integrity"]
    cfg = D.load_config()
    T = {"start": time.time()}

    cycles = [datetime(start.year, start.month, start.day, hour, tzinfo=timezone.utc) + timedelta(days=i)
              for i in range(0, (end - start).days + 1, stride)]
    if gate:
        cycles = cycles[: maxc or 3]
    elif maxc:
        cycles = cycles[:maxc]
    D.log(f"{len(cycles)} cycles {cycles[0]:%Y-%m-%d %HZ}..{cycles[-1]:%Y-%m-%d %HZ}, {len(cfg['stations'])} stations")

    trip = [s["triplet"] for s in cfg["stations"]]
    t = time.time()
    truth = awdb_daily(trip, start - timedelta(days=1), end + timedelta(days=4))
    T["awdb_s"] = round(time.time() - t, 1)
    nobs = {k: sum(len(v["WTEQ"]) for v in truth.values()) for k in ("wteq_values",)}
    if nobs["wteq_values"] < 10 * len(trip):
        raise Fail(f"AWDB returned only {nobs['wteq_values']} WTEQ daily values for {len(trip)} stations: truth is missing, not scoring")
    D.log(f"AWDB: {nobs['wteq_values']} WTEQ daily values, {T['awdb_s']} s")

    W, S, E, N = cfg["box"]
    crop = (W - 0.6, S - 0.6, E + 0.6, N + 0.6)
    geo, grid0 = None, None
    rows, present, gaps = [], [], []
    t_fetch = t_compute = 0.0
    for c in cycles:
        t = time.time()
        try:
            f = D.fetch_cycle(c, LEAD_BLOCKS, crop)
        except (D.Gap, RuntimeError) as e:       # the file/block is not on the bucket, or the download failed after http()'s own retries
            gaps.append({"cycle": c.isoformat(), "why": str(e)[:200]})       # a recorded gap, never filled; counts against G0's presence
            D.log(f"  GAP {c:%Y-%m-%d %HZ}: {str(e)[:120]}")
            print(f"::warning::gap in the NBM cycle {c:%Y-%m-%d %HZ}: {str(e)[:100]}")
            t_fetch += time.time() - t
            continue
        t_fetch += time.time() - t
        t = time.time()
        if geo is None:
            geo = D.Geometry(cfg["box"], cfg["px"], f["lat"], f["lon"])
            grid0 = (f["lat"].copy(), f["lon"].copy())
            T["geometry_s"] = round(time.time() - t, 1)
            T["dem_s"] = geo.dem_s
        elif f["lat"].shape != grid0[0].shape or abs(f["lat"] - grid0[0]).max() > 1e-4 or abs(f["lon"] - grid0[1]).max() > 1e-4:
            raise Fail(f"{c}: the NBM grid differs from the first cycle's; the geometry would be wrong")
        recs = D.cycle_records(cfg, geo, c, f, None, {})
        t_compute += time.time() - t
        present.append(c)
        for r in recs:
            day = next((d for d in r["days"] if d["complete"] and d["lead_end_h"] == LEAD_H), None)
            if day is None:
                raise Fail(f"{c} {r['station']}: no complete day ending at lead {LEAD_H} h")
            dd = date.fromisoformat(day["date"])
            tr = truth[r["station"]]
            obs, why, w0, w1, dswe, tm = qc(tr["WTEQ"], tr["TMAX"], dd)
            ds_mm = day["ds_liquid_mm"]
            rows.append({"station": r["station"], "elev_ft": r["elev_ft"], "date": day["date"], "cycle": f"{c:%H}z", "lead_h": LEAD_H,
                         "nbm_version": r["nbm_version"], "obs_mm": "" if obs is None else round(obs, 2), "cell_mm": day["cell_apcp_mm"],
                         "ds_mm": "" if ds_mm is None else ds_mm, "paid": 0, "cell_asnow_in": day["cell_asnow_in"],
                         "ds_asnow_in": day["asnow_ds_in"], "base_in": day["base_in"], "grad_in_per_kft": day["grad_in_per_kft"],
                         "zbar_ft": day["zbar_ft"], "no_pattern": int(day["no_pattern"]), "flat_day": int(day["flat_day"]),
                         "wteq0_mm": "" if w0 is None else round(w0, 2), "wteq1_mm": "" if w1 is None else round(w1, 2),
                         "dswe_mm": "" if dswe is None else round(dswe, 2), "tmax_c": "" if tm is None else round(tm, 1), "qc": why,
                         "cycle_utc": c.strftime("%Y-%m-%dT%H:%MZ")})
        if len(present) % 10 == 0:
            D.log(f"  {len(present)} cycles done, fetch {t_fetch:.0f} s, compute {t_compute:.0f} s")
    T["fetch_s"], T["compute_s"] = round(t_fetch, 1), round(t_compute, 1)

    with open(out / "station_days.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    json.dump({"wanted": len(cycles), "present": len(present), "gaps": gaps}, open(out / "cycles.json", "w"), indent=1)

    # ---- G0
    presence = len(present) / len(cycles)
    nbm_rows = [r for r in rows if r["ds_mm"] != ""]
    qc_pass = sum(1 for r in nbm_rows if r["obs_mm"] != "") / max(1, len(nbm_rows))
    reasons = {}
    for r in rows:
        reasons[r["qc"]] = reasons.get(r["qc"], 0) + 1
    g0 = {"cycle_presence": round(presence, 3), "min_cycle_presence": G0["min_cycle_presence"],
          "station_day_qc_pass": round(qc_pass, 3), "min_station_day_qc_pass": G0["min_station_day_qc_pass"],
          "qc_reasons": reasons, "paid_rows": sum(int(r["paid"]) for r in rows), "rows": len(rows),
          "no_pattern_rows": sum(r["no_pattern"] for r in rows), "ds_missing_rows": len(rows) - len(nbm_rows),
          "qc_pass_if_melt_filter_ignored": round(sum(1 for r in nbm_rows if r["qc"] != "wteq_missing" and not r["qc"].startswith("dswe")) / max(1, len(nbm_rows)), 3)}
    parity = []
    if "--no-parity" not in a:
        # two non-trivial cases: the largest downscaled amounts on two different cycles
        cand = sorted((r for r in rows if r["ds_mm"] != ""), key=lambda r: -float(r["ds_asnow_in"]))
        picked, seen = [], set()
        for r in cand:
            if r["cycle_utc"] not in seen and len(picked) < G0["parity_cases_required"]:
                seen.add(r["cycle_utc"])
                picked.append(r)
        if len(picked) < G0["parity_cases_required"]:
            raise Fail(f"only {len(picked)} cycles with a downscaled value to use as parity cases")
        stmap = {s["triplet"]: s for s in cfg["stations"]}
        t = time.time()
        for r in picked:
            c = datetime.strptime(r["cycle_utc"], "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
            parity.append(parity_case(cfg, stmap[r["station"]], c, crop, G0["parity_tolerance_in"], LEAD_BLOCKS))
            D.log(f"  parity {parity[-1]['station']} {parity[-1]['cycle']}: diff {parity[-1]['abs_diff_in']} in "
                  f"({'pass' if parity[-1]['pass'] else 'FAIL'})")
        T["parity_s"] = round(time.time() - t, 1)
        json.dump(parity, open(out / "parity.json", "w"), indent=1)
    g0["parity_cases"] = len(parity)
    g0["parity_pass"] = bool(parity) and all(p["pass"] for p in parity) and len(parity) >= G0["parity_cases_required"]
    g0["pass"] = (presence >= G0["min_cycle_presence"] and qc_pass >= G0["min_station_day_qc_pass"] and g0["paid_rows"] == 0
                  and (g0["parity_pass"] or "--no-parity" in a))
    T["total_s"] = round(time.time() - T["start"], 1)
    json.dump(g0, open(out / "g0.json", "w"), indent=1)
    json.dump(T, open(out / "timing.json", "w"), indent=1)
    print("G0:", json.dumps(g0))
    print("timing:", json.dumps(T))
    if gate or "--no-score" in a:
        return 0 if (g0["pass"] or gate) else 1
    if not g0["pass"]:
        print("G0 FAILED: no scores are reported (gates: fail_means).", file=sys.stderr)
        return 1

    import downscale_score as SC
    scored, dropped = SC.load(out / "station_days.csv")
    res = SC.run(scored, gates)
    res["rows_scored"], res["rows_dropped_missing"] = len(scored), dropped
    json.dump(res, open(out / "score.json", "w"), indent=1, default=str)
    # how fast do discordant pairs accumulate? (primary threshold; a pair is discordant when ds and cell call the day differently)
    thr = gates["thresholds_mm_per_day"]["primary"]
    cum, acc, oy = {}, [], 0
    for x in sorted(scored, key=lambda r: (r["date"], r["station"])):
        oy += x["obs_mm"] >= thr
        if (x["cell_mm"] >= thr) != (x["ds_mm"] >= thr):
            cum[x["date"]] = cum.get(x["date"], 0) + 1
    total = 0
    for d in sorted({x["date"] for x in scored}):
        total += cum.get(d, 0)
        acc.append({"date": d.isoformat(), "cum_discordant": total})
    json.dump({"threshold_mm": thr, "obs_yes_station_days": int(sum(1 for x in scored if x["obs_mm"] >= thr)),
               "discordant_total": total, "by_day": acc}, open(out / "accumulation.json", "w"), indent=1)
    print("score written; G2 verdict string:", res["G2_verdict"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
