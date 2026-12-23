#!/usr/bin/env python3
"""Does the resort SHEET's snow number over-call snow on warm-storm days? (Brian 2026-12-07: "let's check it"). Report only.

    python3 scripts/verify/sheet_warm_check.py r2 <bucket> <account_id> <outDir>   # CI: reads the archive in place
    python3 scripts/verify/sheet_warm_check.py local <archiveDir> <outDir>        # same, from a local archive/ tree

Public sources only (Open-Meteo Previous Runs ECMWF / GFS / GEM, NBM, SNOTEL, BC ASWS, ECCC daily). It refuses to read or
name a paid source. Nothing is written to the bucket, the site or the app.

WHAT THE SHEET SHOWS (traced in the code 2026-12-07, see claude/state-2026-12-07-sheet-warm-days.md)
  The per-resort, per-day snow number is public/blend-forecast.json days[].snow (forecast.snowfall is "on", so
  src/lib/ours.js applySnowfall puts it in place of Snow-Forecast's number). scripts/blend/build.js -> lib.js resortDays:
    water = blend-v1 (public/blend.json): sum over models of weight[lead][model] x water_model x factor[model|lead|region],
            re-normalised over the models present (trace floor not promoted);
    t     = equal-weight mean of each model's precipitation-weighted hourly 2 m temperature of the local day. The
            Open-Meteo forecast is requested AT THE RESORT'S MID HEIGHT (src/data/sf-elevations.json), so t is a
            mid-height temperature;
    snow  = snowFrom(water, t, line, lead): 0 when t > 2.0 C (RAIN_ABOVE_C, the warm-day rain/snow decision, once per day,
            at mid); else water x min(SLR(t), R_warm(t)) / 10 at leads 1-3 (slr.json warm cap, promoted for 1-3), SLR(t) =
            clamp(a + b t, 5, 25) with the region's line where promoted (Sierra & Cascades) else the pooled one. The
            sub-daily split (slr.json hourly) is NOT promoted, so the day rule is what ships.

WHAT IS SCORED: the sheet's snow at lead days 1-3.
  PROXY (the exact as-issued number is only in git since 2026-12-01, see below): the same arithmetic in Python (tested
  against lib.js by test_sheet_warm_check.py), the shipped blend.json / slr.json, applied to the archived Open-Meteo
  Previous Runs previous_day1/2/3 at mid (the same models; 6-hour blocks instead of hours, so t is weighted by block
  precipitation and the local day is shifted by up to 2 h: the same proxy snow_level_check.py used). Needs >= 2 models.
  AS ISSUED: every committed public/blend-forecast.json (git history of main, 2026-12-01 onward); for each resort, date and
  lead the LAST file issued on the day before. Scored and compared with the proxy on the same resort-days; not gated (too
  few days).

TRUTH (the project's snow truth, scripts/verify/build.py; phase rule = snow_level_check.py truth v2)
  Snow = daily snow-depth gain (cm) at SNOTEL / BC ASWS pillows, max(dH, 0), local day as in snow_level_check.py.
  A wet day (gauge P >= 5 mm) whose depth did not rise counts as 0 snow only if the station's day-mean temperature was >= 1 C
  (v2 "rain"); with a colder day-mean it is UNCONFIRMED (settling of new snow) and dropped (sensitivity: counted as 0).
  Faults (|dH| > 150, P outside 0-150) dropped. Missing is missing, never zero.
  PAIRS: STRICT = station <= 25 km from the resort and within 300 m of its mid height (build.py). Resort-day truth = median
  over its strict stations with a valid reading. LOOSE (sensitivity) = every mapped station (<= 30 km) within 500 m of mid.
  ECCC manual snowfall (total_snow, cm) is a separate truth, reported for the Coast, not gated (as build.py keeps it apart).

WARM / COLD (fixed before any number): observed temperature, not observed phase. Classifying by the observed phase at the
  very station being scored would make every rain day a false alarm by construction.
  T_mid_obs = median over the strict stations of (station day-mean temperature + 0.0065 x (station height - mid)).
  WARM resort-day: T_mid_obs >= -1.0 C.   COLD: T_mid_obs < -1.0 C.   No station temperature: neither (counted).
  Sensitivities (reported, not gated): W0 = snow_level_check.py's warm-storm dates (a date on which any of the range's
  stations observed RAIN or MIXED); W2 = forecast-warm (the sheet's own t >= -1.0 C).

SCORES per range x lead x stratum: n resort-days, volume ratio sum(sheet) / sum(observed); water ratio sum(sheet water) /
  sum(gauge P) (is it the water or the phase?); at 2.5 / 10 / 20 cm (1 / 4 / 8 in; SNOTEL depth is read in whole inches):
  POD, FAR, CSI, frequency bias, Brier. The sheet is one number, not a probability: its Brier score is the 0/1 Brier
  ((false alarms + misses) / n), stated as such. 90 % ranges: 1000 resamples of 7-day date blocks (fixed seed), one
  resample shared by every stratum and forecast so differences are paired.

GATE (written 2026-12-07 BEFORE any number was computed; lead day 1, strict pairs, primary truth, WARM stratum)
  ENOUGH DATA: >= 25 warm resort-days observed >= 10 cm AND >= 25 with the sheet >= 10 cm, on >= 10 distinct dates.
      Fewer = NOT ENOUGH DATA: nothing claimed; the report says how many more warm storm dates are needed at the observed rate.
  PASS: volume ratio within 0.75-1.25 AND FAR at 10 cm (4 in) <= 0.15.
  FAIL otherwise: "over-calls" if ratio > 1.25 or FAR > 0.15 (ratio > 1.25 first), "under-calls" if ratio < 0.75.
  WARM-SPECIFIC (reported beside the verdict): the 90 % range of warm ratio / cold ratio is entirely above 1. Depth gain
      under-reads new snow (settling), more so on warm days, so a ratio above 1 on BOTH strata is partly the truth; only the
      warm/cold contrast isolates the warm-day rule.
  COUNTERFACTUAL (clearly labelled, NOT shipped): NBM's archived snow level (the day's precipitation-weighted line, 12z cycle
      `lead` days before, as snow_level_check.nbm_day_line) as the rain/snow switch at mid:
        CF-veto:   the sheet's snow, but 0 where mid < NBM line (can only remove snow);
        CF-switch: snow = water x min(SLR(t), R_warm(t)) / 10 where mid >= NBM line, else 0 (the 2 C cut replaced).
      Scored on the warm resort-days that have an NBM line, beside the sheet on the SAME days. CLEARLY BETTER = 90 % range of
      CSI10(CF) - CSI10(sheet) entirely above 0. Also gated with the same PASS rule.
  Thresholds are judgment, stated before the run and not tuned after it. The FAR bar (0.15 at 4 in) is strict for a daily
  snow amount; the cold control shows whether a failure is about warm days at all.

ALL-STRATA GATE FOR THE NBM VETO (PR #28's merge condition; written 2026-12-08 BEFORE any all-strata number was computed)
    python3 scripts/verify/sheet_warm_check.py allstrata r2 <bucket> <account_id> <outDir>   (or: allstrata local <archiveDir> <outDir>)
  Why: the CF-veto above was scored on observed-WARM days only, a sample selected on the outcome. On observed-cold days the veto can
  only turn snow that fell into a miss, and that was never counted. This scores it on every day.
  POPULATION: the 14 resorts PR #28 changes (Cascades: mt-baker, crystal, stevens-pass, mt-bachelor; Coast: whistler, cypress; Tahoe:
      the 8). Every resort-day with usable truth (the truth above, unchanged: PR #24 v2 phase rule, strict pairs <= 25 km and within
      300 m of mid, pillow depth gain) AND an NBM day line at that lead, in ALL strata: warm, cold and unknown temperature. VETO =
      cf_veto (the proxy sheet, 0 where mid < NBM's day line). SHADOW = the proxy sheet (today's 2 C rule). Same days for both.
      NBM cycle: lead L >= 1 = the 12z cycle of the UTC date L days before (as scored so far); lead 0 = the 00z cycle of the same
      UTC date (issued the evening before, local time).
  GROUPS: L1 = lead 1 (decides); L23 = leads 2 and 3 pooled (the veto ships there too); L0 = lead 0; L456 = leads 4-6 pooled
      (L0 and L456: report only, "is extending supported"). Each per range (Cascades, Coast, Tahoe) and pooled over the three.
  TESTS, at 10 cm (4 in), per group:
    (iv) ENOUGH DATA: >= 40 resort-days observed >= 10 cm (all strata). Else NOT ENOUGH DATA, nothing claimed.
    (i)  all-days CSI(veto) >= CSI(shadow), AND the 5th percentile of the 7-day-block bootstrap of CSI(veto) - CSI(shadow)
         (1000 resamples, as above) >= -0.01.
    (ii) observed-COLD days: POD(shadow) - POD(veto) <= 0.03 (absolute).
    (iii) all-days FAR(veto) <= FAR(shadow).
  VERDICT per range (and pooled): NOT ENOUGH DATA if (iv) fails at L1. REJECT if L1 fails (i), (ii) or (iii). ACCEPT if L1 passes
      and L23 passes (i)-(iii). "ACCEPT AT LEAD 1 ONLY" if L1 passes and L23 fails one of them (then the flag would need scoping
      to lead 1 for that range). Extension to L0 / L456: SUPPORTED only if that group passes (i)-(iv); else NOT SUPPORTED or
      NOT ENOUGH DATA.
  WHY THESE NUMBERS (judgment, fixed before the run and not tuned after it):
    - (i) The veto is built for warm days, a minority of all days, so a significant all-days CSI GAIN would need far more data than
      exists; the test is "no loss": point estimate not lower, and a loss larger than 0.01 CSI ruled out at one-sided 95 %. With
      ~40-150 observed events, 0.01 is about one hit turning into a miss: the smallest loss the data can resolve.
    - (ii) The veto only removes snow, so on cold days it can only lower POD; any drop is a real loss, not noise, and these are
      the powder days the app exists for. 0.03 = 3 of every 100 observed >= 4 in cold days lost. Not 0, because the cold stratum
      is defined from a station temperature moved to mid with a fixed lapse rate, so it holds marginal days near -1 C where the
      true snow line can sit at mid.
    - (iii) The veto's only purpose is fewer false alarms; if the all-days FAR does not fall it does nothing useful.
    - (iv) Below ~40 observed events one hit moves CSI by more than 0.02, twice the tolerance in (i), so the test can't resolve.
  ALSO REPORTED (not gated): 1 in and 8 in POD/FAR/CSI, the 0/1 Brier at 1/4/8 in, the volume ratio by stratum (warm / cold /
  unknown / all), sample sizes by stratum, and resort-days without an NBM line (which fall back to 2 C live).
  REPRODUCTION CHECK: the lead-1 warm CF numbers of runs 47868582474 / 48187606943 must come out again (volume / FAR4 / CSI4,
      sheet -> veto: Cascades 3.01/0.68/0.31 -> 2.10/0.57/0.39; Coast 4.76/0.74/0.26 -> 2.42/0.59/0.36; Tahoe 2.94/0.60/0.39 ->
      2.30/0.51/0.45), within 0.02 (the archive gains a day or two between runs); printed REPRODUCED or loudly MISMATCH.
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
import snow_level_check as SL  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
LAPSE = 0.0065
RAIN_ABOVE_C = 2.0
WARM_T = -1.0
THR = (2.5, 10.0, 20.0)
GATE_THR = 10.0
MIN_EVENTS, MIN_DATES = 25, 10
RATIO_LO, RATIO_HI, FAR_MAX = 0.75, 1.25, 0.15
STRICT_KM, STRICT_DZ = 25.0, 300.0
LOOSE_KM, LOOSE_DZ = 30.0, 500.0
LEADS = (1, 2, 3)
N_BOOT, BLOCK_DAYS, SEED = 1000, 7, 20261207
PAID = SL.PAID
RANGES = {
    "Cascades": ("mt-baker", "stevens-pass", "crystal", "mt-bachelor"),
    "Coast": ("whistler", "cypress"),
    "Tahoe": ("palisades", "northstar", "homewood", "sugar-bowl", "heavenly", "kirkwood", "sierra-at-tahoe", "mt-rose"),
    "Wasatch (cold control)": ("snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"),
    "Colorado (cold control)": ("vail", "breckenridge", "arapahoe-basin", "steamboat", "telluride", "crested-butte",
                                "aspen-highlands", "wolf-creek"),
}
WARM_RANGES = ("Cascades", "Coast", "Tahoe")


# ============================================================ the sheet's arithmetic (mirror of scripts/blend/lib.js)
def nearest_lead(table, lead):
    leads = sorted(int(k) for k in (table or {}) if str(k).lstrip("-").isdigit())
    if not leads:
        return None
    best = leads[0]
    for l in leads:
        if abs(l - lead) < abs(best - lead):
            best = l
    return str(best)


def blend_day(per_model, lead, region, params):
    """per_model: {model: (water, t)} -> (water, t, n) or None. lib.js blendDay without the shape."""
    key = nearest_lead(params["weights"], lead)
    if key is None:
        return None
    w_sum = w_water = t_sum = 0.0
    n = 0
    for model, (water, t) in per_model.items():
        w = params["weights"].get(key, {}).get(model)
        if not (w is not None and w > 0) or water is None or not np.isfinite(water):
            continue
        f = params.get("factors", {}).get(f"{model}|{key}|{region}")
        if f is None:
            f = params.get("pooled_factors", {}).get(f"{model}|{key}", 1)
        w_sum += w; w_water += w * water * f; t_sum += t; n += 1
    if not n:
        return None
    floor = (params.get("trace_floor_mm") or {}).get(key, 0) if (params.get("trace_floor_promote") or {}).get(key) else 0
    water = w_water / w_sum
    return (0.0 if water < floor else water, t_sum / n, n)


def slr_line_for(slr, resort_id):
    reg = (slr.get("region_of") or {}).get(resort_id)
    e = (slr.get("regions") or {}).get(reg) if reg else None
    if e and e.get("promoted") and np.isfinite(e.get("a", np.nan)) and np.isfinite(e.get("b", np.nan)):
        return {"a": e["a"], "b": e["b"], "clamp": slr.get("clamp"), "warm": slr.get("warm"), "hourly": slr.get("hourly")}
    return {"a": slr["a"], "b": slr["b"], "clamp": slr.get("clamp"), "warm": slr.get("warm"), "hourly": slr.get("hourly")}


def warm_group(lead):
    return "1-3" if lead <= 3 else "4-7"


def slr_of(t, line):
    lo, hi = line.get("clamp") or (5, 25)
    return min(hi, max(lo, line["a"] + line["b"] * t))


def warm_ratio(t, warm):
    xs, ys = (warm or {}).get("t"), (warm or {}).get("r")
    if not isinstance(xs, list) or len(xs) < 2 or t < xs[0]:
        return math.inf
    if t >= xs[-1]:
        return ys[-1]
    i = 0
    while t >= xs[i + 1]:
        i += 1
    return ys[i] + (ys[i + 1] - ys[i]) * (t - xs[i]) / (xs[i + 1] - xs[i])


def ratio_at(t, line, lead):
    """The snow:water ratio the sheet uses below the cut (no 2 C cut here)."""
    r = slr_of(t, line)
    if lead is not None and ((line.get("warm") or {}).get("promote") or {}).get(warm_group(lead)):
        r = min(r, warm_ratio(t, line["warm"]))
    return r


def snow_from(water, t, line, lead):
    """lib.js snowFrom on the daily path. Refuses if the sub-daily split is promoted (this proxy has no hourly shape)."""
    if lead is not None and ((line.get("hourly") or {}).get("promote") or {}).get(warm_group(lead)):
        raise SystemExit("slr.json hourly split is promoted: the daily proxy no longer matches the sheet; update this check")
    if t > RAIN_ABOVE_C:
        return 0.0
    return water * ratio_at(t, line, lead) / 10


def r1(x):
    """lib.js Math.round(x * 10) / 10 (half up)."""
    return math.floor(x * 10 + 0.5) / 10


# ============================================================ forecasts
def om_model_days(om, meta):
    """Previous Runs blocks -> resort_id, model, lead, local_date, t, water (one model's day). Same block rules as
    snow_level_check.om_days, per lead and per model."""
    cols = ["resort_id", "model", "lead", "local_date", "t", "water"]
    if om.empty:
        return pd.DataFrame(columns=cols)
    om = om.copy()
    om["vs"] = pd.to_datetime(om.valid_start, utc=True)
    om["lead"] = om.period_label.str.extract(r"previous_day(\d+)$")[0].astype(int)
    hourly = om[om.variable == "temp"]
    blocks = om[om.variable != "temp"].pivot_table(index=["resort_id", "model", "lead", "vs"], columns="variable",
                                                   values="value", aggfunc="last").reset_index()
    for v in ("precip", "temp_min", "temp_max"):
        if v not in blocks:
            blocks[v] = np.nan
    if not hourly.empty:
        hourly = hourly.assign(bs=hourly.vs.dt.floor("6h"))
        hm = hourly.groupby(["resort_id", "model", "lead", "bs"])["value"].agg(["mean", "count"]).reset_index()
        hm = hm[hm["count"] >= 4].rename(columns={"bs": "vs", "mean": "t_hourly"})[["resort_id", "model", "lead", "vs", "t_hourly"]]
        blocks = blocks.merge(hm, on=["resort_id", "model", "lead", "vs"], how="left")
    else:
        blocks["t_hourly"] = np.nan
    blocks["tb"] = blocks.t_hourly.where(blocks.t_hourly.notna(), (blocks.temp_min + blocks.temp_max) / 2)
    blocks["local_date"] = [(v + pd.Timedelta(hours=3)).tz_convert(meta[r]["tz"]).date() for v, r in zip(blocks.vs, blocks.resort_id)]
    per = []
    for (rid, model, lead, d), g in blocks.groupby(["resort_id", "model", "lead", "local_date"]):
        if len(g) != 4 or g.precip.isna().any() or g.tb.isna().any():
            continue
        per.append((rid, model, int(lead), d, SL.day_t(list(zip(g.precip, g.tb))), float(g.precip.sum())))
    return pd.DataFrame(per, columns=cols)


def sheet_proxy(md, meta, params, slr, z_fc):
    """Per resort, lead, date: the sheet's water, t and snow (rounded as lib.js), from >= 2 models."""
    rows = []
    for (rid, lead, d), g in md.groupby(["resort_id", "lead", "local_date"]):
        if g.model.nunique() < 2:
            continue
        b = blend_day({m: (w, t) for m, w, t in zip(g.model, g.water, g.t)}, lead, meta[rid]["region"], params)
        if b is None:
            continue
        line = slr_line_for(slr, rid)
        rows.append({"resort_id": rid, "lead": lead, "local_date": d, "water": b[0], "t": b[1], "models": b[2],
                     "sheet": r1(snow_from(b[0], b[1], line, lead)), "ratio_nocut": ratio_at(b[1], line, lead),
                     "z_fc": z_fc.get(rid, meta[rid]["mid_m"])})
    return pd.DataFrame(rows)


def add_counterfactuals(fc, nbm_by_lead):
    """CF-veto and CF-switch from NBM's day line (NaN where NBM has no line: those days are left out of CF scores)."""
    parts = []
    for lead, g in fc.groupby("lead"):
        nb = nbm_by_lead.get(lead)
        g = g.merge(nb[["resort_id", "local_date", "nbm_line"]], on=["resort_id", "local_date"], how="left") if nb is not None and len(nb) \
            else g.assign(nbm_line=np.nan)
        parts.append(g)
    fc = pd.concat(parts, ignore_index=True)
    has = fc.nbm_line.notna()
    snow_side = fc.z_fc >= fc.nbm_line
    fc["cf_veto"] = np.where(has, np.where(snow_side, fc.sheet, 0.0), np.nan)
    sw = [r1(w * r / 10) for w, r in zip(fc.water, fc.ratio_nocut)]
    fc["cf_switch"] = np.where(has, np.where(snow_side, sw, 0.0), np.nan)
    return fc


# ============================================================ as issued (git history of public/blend-forecast.json)
def as_issued(root=ROOT, path="public/blend-forecast.json"):
    cols = ["resort_id", "local_date", "lead", "issued_snow", "issued_water", "issued_t", "fetched_at"]
    try:
        shas = subprocess.run(["git", "-C", str(root), "log", "--format=%H", "--", path], capture_output=True, text=True,
                              check=True).stdout.split()
    except Exception as e:  # noqa: BLE001 - reported, not fatal: the proxy is the gated number
        print(f"as-issued: git history not readable ({e})")
        return pd.DataFrame(columns=cols), 0
    rows = []
    for sha in shas:
        try:
            doc = json.loads(subprocess.run(["git", "-C", str(root), "show", f"{sha}:{path}"], capture_output=True, text=True,
                                            check=True).stdout)
        except Exception:  # noqa: BLE001
            continue
        fa = doc.get("fetchedAt") or doc.get("generatedAt")
        for rid, r in (doc.get("resorts") or {}).items():
            for d in r.get("days", []):
                if d.get("lead") in LEADS and d.get("snow") is not None:
                    rows.append((rid, pd.Timestamp(d["date"]).date(), int(d["lead"]), float(d["snow"]), d.get("water"), d.get("t"), fa))
    df = pd.DataFrame(rows, columns=cols)
    if len(df):
        df = df.sort_values("fetched_at").groupby(["resort_id", "local_date", "lead"]).tail(1).reset_index(drop=True)
    return df, len(shas)


# ============================================================ truth
def station_amounts(truth, tday):
    """truth: station-days from snow_level_check (snotel / bc-asws: P, dH; eccc: P, S, dH) -> + T, cls, amt (primary)
    and amt_s1 (unconfirmed counted as 0)."""
    t = truth.merge(tday, on=["station_id", "local_date"], how="left") if len(tday) else truth.assign(T=np.nan)
    if "S" not in t:
        t["S"] = np.nan
    P, dH, S, T = t.P.values.astype(float), t.dH.values.astype(float), t.S.values.astype(float), t["T"].values.astype(float)
    amt = np.full(len(t), np.nan); amt_s1 = np.full(len(t), np.nan); cls = np.empty(len(t), object)
    for i in range(len(t)):
        if t.network.iat[i] == "eccc" and np.isfinite(S[i]):
            if np.isfinite(S[i]) and 0 <= S[i] <= SL.FAULT:
                amt[i] = amt_s1[i] = S[i]; cls[i] = "manual"
            continue
        if not (np.isfinite(P[i]) and 0 <= P[i] <= SL.FAULT and np.isfinite(dH[i]) and abs(dH[i]) <= SL.FAULT):
            continue
        c = SL.classify_pillow(P[i], dH[i], T[i] if np.isfinite(T[i]) else None) if P[i] >= SL.WET_MM else "dry"
        cls[i] = c
        if c == "unconfirmed":
            amt_s1[i] = 0.0
        elif c is None:          # wet, depth did not rise, no temperature: cannot tell settling from rain
            continue
        else:
            amt[i] = amt_s1[i] = max(dH[i], 0.0)
    t["cls"], t["amt"], t["amt_s1"] = cls, amt, amt_s1
    return t


def resort_truth(st, pairs, meta, kind):
    """Median over each resort's paired stations. kind 'pillow' = SNOTEL + BC (the gated truth), 'eccc' = ECCC manual."""
    nets = ("snotel", "bc-asws") if kind == "pillow" else ("eccc",)
    s = st[st.network.isin(nets)]
    if kind == "eccc":
        s = s[s.cls == "manual"]
    j = pairs.merge(s.drop(columns=["resort_id"], errors="ignore"), on="station_id")   # a station can pair with several resorts
    if j.empty:
        return pd.DataFrame(columns=["resort_id", "local_date", "obs", "obs_s1", "P_obs", "T_mid_obs", "n_st"])
    j["T_mid"] = j["T"] + LAPSE * (j.z - j.mid)
    g = j.groupby(["resort_id", "local_date"])
    out = g.agg(obs=("amt", "median"), obs_s1=("amt_s1", "median"), P_obs=("P", "median"), T_mid_obs=("T_mid", "median"),
                n_st=("amt", "count")).reset_index()
    return out[out.obs.notna() | out.obs_s1.notna()]


def make_pairs(mp, meta, km, dz):
    p = mp.copy()
    p["mid"] = p.resort_id.map(lambda r: meta[r]["mid_m"])
    p = p[(p.km <= km) & ((p.z - p.mid).abs() <= dz)]
    return p[["resort_id", "station_id", "source", "km", "z", "mid"]]


# ============================================================ scoring
def cont(f, o, thr):
    fy, oy = f >= thr, o >= thr
    h = int((fy & oy).sum()); fa = int((fy & ~oy).sum()); m = int((~fy & oy).sum()); n = len(f)
    return h, fa, m, n


def scores(f, o, water=None, P=None):
    f, o = np.asarray(f, float), np.asarray(o, float)
    out = {"n": int(len(f)), "obs_sum": float(o.sum()), "fc_sum": float(f.sum()),
           "ratio": float(f.sum() / o.sum()) if o.sum() > 0 else float("nan")}
    if water is not None:
        w, p = np.asarray(water, float), np.asarray(P, float)
        ok = np.isfinite(w) & np.isfinite(p)
        out["water_ratio"] = float(w[ok].sum() / p[ok].sum()) if p[ok].sum() > 0 else float("nan")
    for thr in THR:
        h, fa, m, n = cont(f, o, thr)
        out[f"{thr:g}"] = {"obs_events": h + m, "fc_events": h + fa, "hits": h, "false_alarms": fa, "misses": m,
                           "pod": h / (h + m) if h + m else float("nan"), "far": fa / (h + fa) if h + fa else float("nan"),
                           "csi": h / (h + fa + m) if h + fa + m else float("nan"),
                           "freq_bias": (h + fa) / (h + m) if h + m else float("nan"),
                           "brier01": (fa + m) / n if n else float("nan")}
    return out


def _ratio(f, o):
    s = o.sum()
    return f.sum() / s if s > 0 else np.nan


def _far(f, o, thr=GATE_THR):
    fy = f >= thr
    return ((fy & (o < thr)).sum() / fy.sum()) if fy.sum() else np.nan


def _csi(f, o, thr=GATE_THR):
    fy, oy = f >= thr, o >= thr
    d = (fy | oy).sum()
    return (fy & oy).sum() / d if d else np.nan


def block_groups(dates):
    d = pd.to_datetime(pd.Series(dates)).values.astype("datetime64[D]").astype(np.int64)
    blk = d // BLOCK_DAYS
    ub, inv = np.unique(blk, return_inverse=True)
    return [np.where(inv == i)[0] for i in range(len(ub))]


def boot(df, stats, seed=SEED):
    """stats: {name: fn(sub_df) -> float}. 90 % range over 7-day date blocks, one resample shared by every stat."""
    if df.empty:
        return {k: (float("nan"), float("nan")) for k in stats}
    groups = block_groups(df.local_date)
    rng = np.random.default_rng(seed)
    acc = {k: [] for k in stats}
    for _ in range(N_BOOT):
        idx = np.concatenate([groups[i] for i in rng.integers(0, len(groups), len(groups))])
        sub = df.iloc[idx]
        for k, fn in stats.items():
            acc[k].append(fn(sub))
    out = {}
    for k, v in acc.items():
        v = np.array(v, float); v = v[np.isfinite(v)]
        out[k] = (float(np.percentile(v, 5)), float(np.percentile(v, 95))) if len(v) else (float("nan"), float("nan"))
    return out


def gate(sc, dates):
    o, f = sc[f"{GATE_THR:g}"]["obs_events"], sc[f"{GATE_THR:g}"]["fc_events"]
    if o < MIN_EVENTS or f < MIN_EVENTS or dates < MIN_DATES:
        return "NOT ENOUGH DATA"
    ratio, far = sc["ratio"], sc[f"{GATE_THR:g}"]["far"]
    if RATIO_LO <= ratio <= RATIO_HI and far <= FAR_MAX:
        return "PASS"
    if ratio > RATIO_HI:
        return "FAIL (over-calls: volume)"
    if far > FAR_MAX:
        return "FAIL (over-calls: false alarms)" if ratio >= RATIO_LO else "FAIL (under-calls volume, FAR too high)"
    return "FAIL (under-calls)"


def need_more(sc, dates):
    o, f = sc[f"{GATE_THR:g}"]["obs_events"], sc[f"{GATE_THR:g}"]["fc_events"]
    if not dates:
        return "no warm dates"
    ro, rf = o / dates, f / dates
    head = f"have {dates} warm dates ({o} observed and {f} sheet >= {GATE_THR:g} cm resort-days)"
    if ro <= 0 or rf <= 0:
        return head + "; one side has no events yet, so the rate (and the dates needed) is unknown"
    need = max(MIN_DATES, math.ceil(MIN_EVENTS / ro), math.ceil(MIN_EVENTS / rf))
    return head + f"; need ~{need} at this rate (~{max(need - dates, 0)} more)"


def range_lead(df, rng_name, lead, seed):
    """df: one range, one lead: resort-day rows with obs, sheet, cf_*, water, P_obs, stratum."""
    out = {"range": rng_name, "lead": lead}
    for st in ("warm", "cold", "unknown"):
        g = df[df.stratum == st]
        out[st] = scores(g.sheet, g.obs, g.water, g.P_obs) if len(g) else None
        out[st + "_dates"] = int(g.local_date.nunique())
        out[st + "_resorts"] = sorted(g.resort_id.unique().tolist())
    w = df[df.stratum == "warm"]
    out["verdict"] = gate(out["warm"], out["warm_dates"]) if out["warm"] else "NOT ENOUGH DATA"
    out["why_thin"] = need_more(out["warm"], out["warm_dates"]) if out["warm"] and out["verdict"] == "NOT ENOUGH DATA" else None
    wc = w[w.nbm_line.notna()]
    out["cf_days"] = int(len(wc))
    if len(wc):
        out["cf_sheet_same_days"] = scores(wc.sheet, wc.obs)
        out["cf_veto"] = scores(wc.cf_veto, wc.obs)
        out["cf_switch"] = scores(wc.cf_switch, wc.obs)
        out["cf_veto_verdict"] = gate(out["cf_veto"], int(wc.local_date.nunique()))
        out["cf_switch_verdict"] = gate(out["cf_switch"], int(wc.local_date.nunique()))
    # bootstrap: shared date blocks across strata and forecasts
    W = lambda s: s[s.stratum == "warm"]  # noqa: E731
    C = lambda s: s[s.stratum == "cold"]  # noqa: E731
    WC = lambda s: s[(s.stratum == "warm") & s.nbm_line.notna()]  # noqa: E731
    stats = {
        "warm_ratio": lambda s: _ratio(W(s).sheet.values, W(s).obs.values),
        "cold_ratio": lambda s: _ratio(C(s).sheet.values, C(s).obs.values),
        "warm_over_cold": lambda s: _ratio(W(s).sheet.values, W(s).obs.values) / _ratio(C(s).sheet.values, C(s).obs.values),
        "warm_far10": lambda s: _far(W(s).sheet.values, W(s).obs.values),
        "cold_far10": lambda s: _far(C(s).sheet.values, C(s).obs.values),
        "warm_csi10": lambda s: _csi(W(s).sheet.values, W(s).obs.values),
    }
    if len(wc):
        stats.update({
            "cf_veto_ratio": lambda s: _ratio(WC(s).cf_veto.values, WC(s).obs.values),
            "cf_switch_ratio": lambda s: _ratio(WC(s).cf_switch.values, WC(s).obs.values),
            "cf_veto_minus_sheet_csi10": lambda s: _csi(WC(s).cf_veto.values, WC(s).obs.values) - _csi(WC(s).sheet.values, WC(s).obs.values),
            "cf_switch_minus_sheet_csi10": lambda s: _csi(WC(s).cf_switch.values, WC(s).obs.values) - _csi(WC(s).sheet.values, WC(s).obs.values),
            "cf_veto_minus_sheet_far10": lambda s: _far(WC(s).cf_veto.values, WC(s).obs.values) - _far(WC(s).sheet.values, WC(s).obs.values),
            "cf_switch_minus_sheet_far10": lambda s: _far(WC(s).cf_switch.values, WC(s).obs.values) - _far(WC(s).sheet.values, WC(s).obs.values),
        })
    out["ci90"] = boot(df, stats, seed)
    ci = out["ci90"]
    out["warm_specific"] = bool(np.isfinite(ci["warm_over_cold"][0]) and ci["warm_over_cold"][0] > 1)
    for k in ("veto", "switch"):
        lo = ci.get(f"cf_{k}_minus_sheet_csi10", (np.nan, np.nan))[0]
        out[f"cf_{k}_clearly_better"] = bool(np.isfinite(lo) and lo > 0)
    return out


def warm_sens(df, col_obs="obs", mask=None):
    g = df[mask] if mask is not None else df
    g = g[g[col_obs].notna()]
    return scores(g.sheet, g[col_obs], g.water, g.P_obs) | {"dates": int(g.local_date.nunique())} if len(g) else None


# ============================================================ all-strata veto score (PR #28 merge condition; gate in the docstring)
AS_RANGES = ("Cascades", "Coast", "Tahoe")
AS_LEADS = (0, 1, 2, 3, 4, 5, 6)
AS_GROUPS = (("L1", (1,)), ("L23", (2, 3)), ("L0", (0,)), ("L456", (4, 5, 6)))
AS_MIN_EVENTS, AS_CSI_LB, AS_COLD_POD_DROP = 40, -0.01, 0.03
# lead 0: 00z of the same UTC date; leads >= 1: 12z, L days before. Horizon cut keeps the read small.
AS_NBM_WHERE = ("(hour(issued_at) = 12 AND valid_start < issued_at + INTERVAL 172 HOUR) OR "
                "(hour(issued_at) = 0 AND valid_start < issued_at + INTERVAL 40 HOUR)")
REPRO = {  # lead 1, warm, days with an NBM line: (sheet ratio, FAR10, CSI10) -> (veto ratio, FAR10, CSI10); runs 47868582474 / 48187606943
    "Cascades": ((3.01, 0.68, 0.31), (2.10, 0.57, 0.39)),
    "Coast": ((4.76, 0.74, 0.26), (2.42, 0.59, 0.36)),
    "Tahoe": ((2.94, 0.60, 0.39), (2.30, 0.51, 0.45)),
}
REPRO_TOL = 0.02


def nbm_days_leads(nb, meta, leads):
    """snow_level_check.nbm_days for several leads in ONE pass (vectorised; tested equal to it for 12z leads).
    Lead L >= 1 = the 12z cycle of the UTC date L days before the local day; lead 0 = the 00z cycle of the same UTC date.
    -> {lead: DataFrame(resort_id, local_date, nbm_line, nbm_precip, cycle)}"""
    cols = ["resort_id", "local_date", "nbm_line", "nbm_precip", "cycle"]
    if nb.empty:
        return {l: pd.DataFrame(columns=cols) for l in leads}
    nb = nb.copy()
    nb["vs"] = pd.to_datetime(nb.valid_start, utc=True)
    nb["iss"] = pd.to_datetime(nb.issued_at, utc=True)
    w = nb.pivot_table(index=["resort_id", "iss", "vs"], columns="variable", values="value", aggfunc="last").reset_index()
    w = w[w.vs.notna()]
    for v in ("precip", "snow_level_min", "snow_level_max"):
        if v not in w:
            w[v] = np.nan
    ld = pd.Series(index=w.index, dtype=object)
    for rid, g in w.groupby("resort_id"):
        ld.loc[g.index] = (g.vs + pd.Timedelta(hours=3)).dt.tz_convert(meta[rid]["tz"]).dt.date
    w["local_date"] = ld
    iss_date = w.iss.dt.tz_localize(None).dt.normalize()
    gap = (pd.to_datetime(pd.Series(list(w.local_date), index=w.index)) - iss_date).dt.days
    hr = w.iss.dt.hour
    w["lead"] = np.where((hr == 12) & (gap >= 1), gap, np.where((hr == 0) & (gap == 0), 0, -1))
    w = w[w.lead.isin(list(leads))]
    lo, hi, p = w.snow_level_min.values.astype(float), w.snow_level_max.values.astype(float), w.precip.values.astype(float)
    have = np.isfinite(lo) & np.isfinite(hi)
    mid = np.where(have, (lo + hi) / 2, 0.0)
    pw = np.where(have, np.where(np.isfinite(p), p, 0.0), 0.0)
    w = w.assign(_n=1, _pna=~np.isfinite(p), _have=have.astype(int), _p=pw, _ps=pw * mid, _s=mid, _pp=np.where(np.isfinite(p), p, 0.0))
    a = w.groupby(["lead", "resort_id", "local_date", "iss"]).agg(n=("_n", "sum"), pna=("_pna", "sum"), nh=("_have", "sum"), psum=("_p", "sum"),
                                                                  ps=("_ps", "sum"), s=("_s", "sum"), precip=("_pp", "sum")).reset_index()
    a = a[(a.n == 4) & (a.pna == 0) & (a.nh >= 2)]
    a["nbm_line"] = np.where(a.psum > 0.5, a.ps / a.psum.where(a.psum > 0, 1), a.s / a.nh)
    a["nbm_precip"] = a.precip.astype(float)
    a["cycle"] = [x.isoformat() for x in a.iss]
    return {l: a[a.lead == l][cols].reset_index(drop=True) for l in leads}


def _block_counts(df, cols, thr=GATE_THR):
    """Per 7-day date block: hits / false alarms / misses at thr for each forecast column. -> (blocks x 3k) int array."""
    blk = pd.to_datetime(pd.Series(list(df.local_date))).values.astype("datetime64[D]").astype(np.int64) // BLOCK_DAYS
    _, inv = np.unique(blk, return_inverse=True)
    o = df.obs.values >= thr
    out = []
    for c in cols:
        f = df[c].values >= thr
        for x in (f & o, f & ~o, ~f & o):
            out.append(np.bincount(inv, weights=x.astype(float), minlength=inv.max() + 1))
    return np.stack(out, axis=1)


def _boot_csi_diff(df, seed=SEED):
    """90 % range (5th, 95th pct) of CSI10(veto) - CSI10(shadow), 7-day date blocks, N_BOOT resamples (counts, not row copies)."""
    if df.empty:
        return (float("nan"), float("nan"))
    m = _block_counts(df, ["cf_veto", "sheet"])
    nb = m.shape[0]
    rng = np.random.default_rng(seed)
    w = np.stack([np.bincount(rng.integers(0, nb, nb), minlength=nb) for _ in range(N_BOOT)])   # resample weights
    t = w @ m
    with np.errstate(invalid="ignore", divide="ignore"):
        cv = t[:, 0] / (t[:, 0] + t[:, 1] + t[:, 2])
        cs = t[:, 3] / (t[:, 3] + t[:, 4] + t[:, 5])
    d = (cv - cs)[np.isfinite(cv - cs)]
    return (float(np.percentile(d, 5)), float(np.percentile(d, 95))) if len(d) else (float("nan"), float("nan"))


def veto_group(df, seed=SEED, diff_range=None):
    """df: resort-days of one range (or pooled) and one lead group, with an NBM line and truth. Veto vs shadow, all strata.
    diff_range(df) -> (low, high) of CSI10(veto) - CSI10(shadow) replaces the 7-day-block bootstrap (phase_ranges_check.py stage 3)."""
    k = f"{GATE_THR:g}"
    out = {"n": int(len(df)), "dates": int(df.local_date.nunique()), "strata": {}}
    v, s = scores(df.cf_veto, df.obs), scores(df.sheet, df.obs)
    out["veto"], out["shadow"] = v, s
    for st in ("warm", "cold", "unknown"):
        g = df[df.stratum == st]
        out["strata"][st] = {"n": int(len(g)), "obs_events10": int((g.obs >= GATE_THR).sum()),
                             "veto": scores(g.cf_veto, g.obs) if len(g) else None, "shadow": scores(g.sheet, g.obs) if len(g) else None}
    out["obs_events10"] = v[k]["obs_events"]
    out["csi_diff_ci90"] = diff_range(df) if diff_range else _boot_csi_diff(df, seed)
    cold = out["strata"]["cold"]
    pod_v = cold["veto"][k]["pod"] if cold["veto"] else float("nan")
    pod_s = cold["shadow"][k]["pod"] if cold["shadow"] else float("nan")
    out["cold_pod_drop"] = float(pod_s - pod_v) if np.isfinite(pod_v) and np.isfinite(pod_s) else float("nan")
    far_v = 0.0 if v[k]["fc_events"] == 0 else v[k]["far"]
    far_s = 0.0 if s[k]["fc_events"] == 0 else s[k]["far"]
    lb = out["csi_diff_ci90"][0]
    out["tests"] = {
        "iv_enough": bool(out["obs_events10"] >= AS_MIN_EVENTS),
        "i_csi": bool(np.isfinite(v[k]["csi"]) and np.isfinite(s[k]["csi"]) and v[k]["csi"] >= s[k]["csi"] and np.isfinite(lb) and lb >= AS_CSI_LB),
        # no observed >= 4 in cold day = nothing the veto could miss: passes, and says so
        "ii_cold_pod": bool(not np.isfinite(out["cold_pod_drop"]) or out["cold_pod_drop"] <= AS_COLD_POD_DROP),
        "iii_far": bool(far_v <= far_s),
    }
    out["passes_i_iii"] = out["tests"]["i_csi"] and out["tests"]["ii_cold_pod"] and out["tests"]["iii_far"]
    return out


def veto_verdict(groups):
    """groups: {"L1": veto_group, "L23": ..., "L0": ..., "L456": ...} -> (verdict, {"L0": ext, "L456": ext})."""
    l1, l23 = groups.get("L1"), groups.get("L23")
    if not l1 or not l1["tests"]["iv_enough"]:
        verdict = "NOT ENOUGH DATA"
    elif not l1["passes_i_iii"]:
        verdict = "REJECT"
    elif not l23 or not l23["n"] or not l23["passes_i_iii"]:     # leads 2-3 unscored counts as not passed
        verdict = "ACCEPT AT LEAD 1 ONLY"
    else:
        verdict = "ACCEPT"
    ext = {}
    for gk in ("L0", "L456"):
        g = groups.get(gk)
        if not g or not g["n"] or not g["tests"]["iv_enough"]:
            ext[gk] = "NOT ENOUGH DATA"
        else:
            ext[gk] = "SUPPORTED" if g["passes_i_iii"] else "NOT SUPPORTED"
    return verdict, ext


def reproduce(J1):
    """Lead-1 warm CF numbers of the earlier runs. J1: lead-1 resort-days (all strata) with nbm_line."""
    lines, ok = [], True
    k = f"{GATE_THR:g}"
    for rng, (exp_s, exp_v) in REPRO.items():
        g = J1[(J1.range == rng) & (J1.stratum == "warm") & J1.nbm_line.notna()]
        if g.empty:
            lines.append(f"{rng}: MISMATCH (no warm lead-1 days)"); ok = False; continue
        s, v = scores(g.sheet, g.obs), scores(g.cf_veto, g.obs)
        got_s, got_v = (s["ratio"], s[k]["far"], s[k]["csi"]), (v["ratio"], v[k]["far"], v[k]["csi"])
        good = all(abs(a - b) <= REPRO_TOL for a, b in zip(got_s + got_v, exp_s + exp_v))
        ok &= good
        lines.append(f"{rng} ({len(g)} warm days): sheet {'/'.join(f'{x:.2f}' for x in got_s)} -> veto {'/'.join(f'{x:.2f}' for x in got_v)} "
                     f"(expected {'/'.join(f'{x:.2f}' for x in exp_s)} -> {'/'.join(f'{x:.2f}' for x in exp_v)}): "
                     f"{'REPRODUCED' if good else 'MISMATCH'}")
    return ok, lines


def allstrata_report(res, repro_ok, repro_lines, log):
    k = f"{GATE_THR:g}"
    L = ["# NBM snow-line veto scored on ALL strata (PR #28 merge condition)", "",
         f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%MZ}. Gate: sheet_warm_check.py docstring, ALL-STRATA GATE (written before the run). "
         "Veto = proxy sheet, 0 where mid < NBM's day line; shadow = proxy sheet (2 C rule); same resort-days (truth + NBM line), "
         "warm + cold + unknown temperature. Truth: pillow depth gain, strict pairs, PR #24 v2.", "", "## Inputs", ""]
    L += [f"- {x}" for x in log]
    L += ["", "## Reproduction of the warm-only lead-1 numbers", "", f"**{'REPRODUCED' if repro_ok else 'MISMATCH'}**", ""]
    L += [f"- {x}" for x in repro_lines]
    L += ["", "## Verdicts", "", "| range | verdict | extend to lead 0 | extend to leads 4-6 |", "|---|---|---|---|"]
    for name, r in res.items():
        L.append(f"| {name} | **{r['verdict']}** | {r['ext']['L0']} | {r['ext']['L456']} |")
    L += ["", "## Gate tests at 4 in (10 cm)", "",
          "| range | group | n (dates) | obs >= 4 in | CSI shadow -> veto | CSI diff [90%] | FAR shadow -> veto | POD shadow -> veto | cold POD shadow -> veto (drop) | (iv) (i) (ii) (iii) |",
          "|---|---|---|---|---|---|---|---|---|---|"]
    yn = lambda b: "Y" if b else "n"  # noqa: E731
    for name, r in res.items():
        for gk, g in r["groups"].items():
            if not g or not g["n"]:
                L.append(f"| {name} | {gk} | 0 | | | | | | | |"); continue
            v, s, c = g["veto"][k], g["shadow"][k], g["strata"]["cold"]
            cp = (f"{f2(c['shadow'][k]['pod'])} -> {f2(c['veto'][k]['pod'])} ({f2(g['cold_pod_drop'], 3)})" if c["veto"] else "—")
            t = g["tests"]
            L.append(f"| {name} | {gk} | {g['n']} ({g['dates']}) | {g['obs_events10']} | {f2(s['csi'])} -> {f2(v['csi'])} | {ci(g['csi_diff_ci90'], 3)} | "
                     f"{f2(s['far'])} -> {f2(v['far'])} | {f2(s['pod'])} -> {f2(v['pod'])} | {cp} | "
                     f"{yn(t['iv_enough'])} {yn(t['i_csi'])} {yn(t['ii_cold_pod'])} {yn(t['iii_far'])} |")
    L += ["", "## Sample sizes, volume ratio and 4 in counts by stratum", "",
          "| range | group | stratum | n | obs >= 4 in | volume ratio shadow -> veto | fc >= 4 in shadow -> veto | hits shadow -> veto |",
          "|---|---|---|---|---|---|---|---|"]
    for name, r in res.items():
        for gk, g in r["groups"].items():
            if not g or not g["n"]:
                continue
            rows = [("all", g["n"], g["obs_events10"], g["shadow"], g["veto"])]
            rows += [(st, x["n"], x["obs_events10"], x["shadow"], x["veto"]) for st, x in g["strata"].items()]
            for st, n, oe, s, v in rows:
                if not n:
                    L.append(f"| {name} | {gk} | {st} | 0 | | | | |"); continue
                L.append(f"| {name} | {gk} | {st} | {n} | {oe} | {f2(s['ratio'])} -> {f2(v['ratio'])} | {s[k]['fc_events']} -> {v[k]['fc_events']} | "
                         f"{s[k]['hits']} -> {v[k]['hits']} |")
    L += ["", "## 1 / 4 / 8 in, all strata (POD/FAR/CSI, 0/1 Brier)", "",
          "| range | group | forecast | >= 1 in | >= 4 in | >= 8 in | Brier 0/1 at 1 / 4 / 8 in |", "|---|---|---|---|---|---|---|"]
    for name, r in res.items():
        for gk, g in r["groups"].items():
            if not g or not g["n"]:
                continue
            for lab in ("shadow", "veto"):
                s = g[lab]
                p = lambda t: f"{f2(s[t]['pod'])}/{f2(s[t]['far'])}/{f2(s[t]['csi'])} ({s[t]['obs_events']})"  # noqa: E731
                L.append(f"| {name} | {gk} | {lab} | {p('2.5')} | {p('10')} | {p('20')} | "
                         f"{f2(s['2.5']['brier01'], 3)} / {f2(s['10']['brier01'], 3)} / {f2(s['20']['brier01'], 3)} |")
    return "\n".join(L) + "\n"


def joined_days(con, base, targets, meta, params, slr, leads, nbm_leads, nbm_where):
    """Resort-days of `targets` with the proxy sheet, NBM's day line / CF veto and the pillow truth (strict pairs), every stratum.
    leads: forecast leads scored. nbm_leads: NBM leads read; 1 must be among them (the SNOTEL day alignment uses it).
    -> (J or None when no forecast or no truth could be built, log lines, {"alignment": "start" | "end" | None, "resorts_*": ids})."""
    D = load(con, base, targets, leads=leads, nbm_where=nbm_where)
    log = list(D["log"])
    info = {"alignment": None, "resorts_forecast": [], "resorts_pairs": []}
    print("loaded", flush=True)
    mp = D["map"]
    mp_near = mp.sort_values("km").drop_duplicates(["source", "station_id"]).reset_index(drop=True)
    z_fc = D["om"].groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan).to_dict()
    off = {r: (z_fc[r], meta[r]["mid_m"]) for r in z_fc if np.isfinite(z_fc[r]) and meta[r]["mid_m"] and abs(z_fc[r] - meta[r]["mid_m"]) > 50}
    log.append("forecast height = mid for every resort" if not off else f"WARNING forecast height differs from mid by > 50 m: {off}")
    md = om_model_days(D.pop("om"), meta)
    fc = sheet_proxy(md, meta, params, slr, z_fc)
    del md
    if fc.empty:
        return None, log, info
    info["resorts_forecast"] = sorted(fc.resort_id.unique())
    print("proxy built", flush=True)
    nbm_by_lead = nbm_days_leads(D.pop("nbm"), meta, nbm_leads)
    fc = add_counterfactuals(fc, nbm_by_lead)
    log.append(f"proxy sheet resort-days by lead: {fc.groupby('lead').size().to_dict()}; with an NBM line: "
               f"{fc[fc.nbm_line.notna()].groupby('lead').size().to_dict()}")
    print("nbm lines built", flush=True)
    sn = SL.snotel_days(D["snotel"], mp_near, meta, nbm_by_lead[1])
    sn_df, align, align_r = (sn if isinstance(sn, tuple) else (pd.DataFrame(), "n/a", {}))
    info["alignment"] = align if isinstance(sn, tuple) else None
    log.append(f"SNOTEL day alignment: {align} (gauge gain vs NBM day precip r: {align_r})")
    parts = [x for x in (sn_df, SL.bc_days(D["bc"], mp_near, meta), SL.eccc_days(D["eccc"], mp_near, meta)) if len(x)]
    if not parts:
        return None, log, info
    truth = pd.concat(parts, ignore_index=True)
    tday = SL.station_tday(D["temps"], mp_near, meta)
    st = station_amounts(truth, tday)
    strict = make_pairs(mp, meta, STRICT_KM, STRICT_DZ)
    pillow = strict[strict.source.isin(["snotel", "bc-asws"])]
    info["resorts_pairs"] = sorted(pillow.resort_id.unique())
    log.append("strict pillow pairs per resort: " + str({r: int((pillow.resort_id == r).sum()) for r in targets}))
    rt = resort_truth(st, pillow, meta, "pillow")
    J = fc.merge(rt, on=["resort_id", "local_date"], how="inner")
    J = J[J.obs.notna()].copy()
    J["stratum"] = np.where(J.T_mid_obs.isna(), "unknown", np.where(J.T_mid_obs >= WARM_T, "warm", "cold"))
    return J, log, info


def main_allstrata(argv):
    """argv: [prog, 'allstrata', mode, ...]. Lean: only the 14 resorts, one NBM pass, counts-based bootstrap."""
    mode = argv[2]
    con, base = SL.connect(mode, argv[3:5] if mode == "r2" else argv[3:4])
    out = Path(argv[5] if mode == "r2" else argv[4])
    out.mkdir(parents=True, exist_ok=True)
    params = json.loads((ROOT / "public/blend.json").read_text())
    slr = json.loads((ROOT / "public/slr.json").read_text())
    meta = SL.resorts_meta()
    targets = sorted(set(sum((RANGES[r] for r in AS_RANGES), ())))
    missing = [r for r in targets if r not in meta]
    if missing or len(targets) != 14:
        raise SystemExit(f"expected the 14 resorts of PR #28; missing {missing}, have {len(targets)}")
    J, log, _info = joined_days(con, base, targets, meta, params, slr, AS_LEADS, AS_LEADS, AS_NBM_WHERE)
    if J is None:
        raise SystemExit("no proxy sheet days or no station truth built: check the Previous Runs and station reads")
    rng_of = {r: k for k in AS_RANGES for r in RANGES[k]}
    J["range"] = J.resort_id.map(rng_of)
    log.append(f"resort-days with truth by lead: {J.groupby('lead').size().to_dict()}; of those without an NBM line (fall back to 2 C live, "
               f"left out): {J[J.nbm_line.isna()].groupby('lead').size().to_dict()}")
    print("truth joined", flush=True)
    repro_ok, repro_lines = reproduce(J[J.lead == 1])
    print(("REPRODUCED" if repro_ok else "REPRODUCTION MISMATCH") + ": " + " | ".join(repro_lines), flush=True)
    Jn = J[J.nbm_line.notna()]
    res = {}
    for i, name in enumerate(AS_RANGES + ("Pooled (3 ranges)",)):
        sub = Jn if name.startswith("Pooled") else Jn[Jn.range == name]
        groups = {gk: veto_group(sub[sub.lead.isin(ls)], SEED + 100 * i + j) for j, (gk, ls) in enumerate(AS_GROUPS)}
        verdict, ext = veto_verdict(groups)
        res[name] = {"verdict": verdict, "ext": ext, "groups": groups}
        print(f"scored {name}: {verdict}", flush=True)
    txt = allstrata_report(res, repro_ok, repro_lines, log)
    if any(p in txt.lower() for p in PAID):
        raise SystemExit("report names a paid source; refusing to write it")
    (out / "veto_allstrata_report.md").write_text(txt)
    (out / "veto_allstrata.json").write_text(json.dumps({"reproduced": repro_ok, "results": res}, indent=1, default=str))
    print(txt, flush=True)
    return res, repro_ok


# ============================================================ archive reads
def load(con, base, resorts, leads=LEADS, nbm_where="hour(issued_at) = 12"):
    """nbm_where: which NBM cycles (and horizon) to read; the default is what the warm check scored (12z only)."""
    ids = SL.lit(resorts)
    log = []
    mp = con.execute(f"""
      SELECT source, resort_id, station_id, arg_max(value, fetched_at) AS km, arg_max(elevation_m, fetched_at) AS z
      FROM (SELECT source, resort_id, station_id, variable, value, elevation_m, fetched_at FROM {SL.src(base, 'snotel')} WHERE kind = 'mapping'
            UNION ALL BY NAME
            SELECT source, resort_id, station_id, variable, value, elevation_m, fetched_at FROM {SL.src(base, 'bc-asws')} WHERE kind = 'mapping'
            UNION ALL BY NAME
            SELECT source, resort_id, station_id, variable, value, elevation_m, fetched_at FROM {SL.src(base, 'eccc-daily')}
            WHERE kind = 'mapping' AND parser_version IN ('eccc-daily-2', 'eccc-daily-history-2'))
      WHERE variable = 'candidate_distance' AND resort_id IN {ids} AND elevation_m IS NOT NULL
      GROUP BY ALL""").df()
    log.append(f"station-resort mappings: {len(mp)} ({mp.groupby('source').size().to_dict()})")
    sid = lambda s: SL.lit(mp.loc[mp.source == s, "station_id"].unique()) if (mp.source == s).any() else "('')"  # noqa: E731
    sn = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {SL.src(base, 'snotel')}
      WHERE kind = 'observation' AND period_label = 'daily' AND variable IN ('swe', 'snow_depth', 'precip_accum')
        AND value IS NOT NULL AND station_id IN {sid('snotel')}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    bc = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {SL.src(base, 'bc-asws')}
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable IN ('swe', 'snow_depth', 'precip_accum')
        AND value IS NOT NULL AND station_id IN {sid('bc-asws')}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    ec = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {SL.src(base, 'eccc-daily')}
      WHERE kind = 'observation' AND variable IN ('total_precip', 'total_snow', 'snow_depth')
        AND value IS NOT NULL AND station_id IN {sid('eccc-daily')}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    tsn = con.execute(f"""
      SELECT station_id, variable, period_label, valid_start, value FROM {SL.src(base, 'snotel')}
      WHERE kind = 'observation' AND ((variable = 'temp' AND period_label = 'hourly') OR (variable IN ('temp_max', 'temp_min') AND period_label = 'daily'))
        AND value IS NOT NULL AND station_id IN {sid('snotel')}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, period_label, valid_start ORDER BY fetched_at DESC) = 1""").df()
    tbc = con.execute(f"""
      SELECT station_id, variable, 'hourly' AS period_label, valid_start, value FROM {SL.src(base, 'bc-asws')}
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable = 'temp' AND value IS NOT NULL AND station_id IN {sid('bc-asws')}
      QUALIFY row_number() OVER (PARTITION BY station_id, valid_start ORDER BY fetched_at DESC) = 1""").df()
    tec = con.execute(f"""
      SELECT station_id, variable, 'daily' AS period_label, valid_start, value FROM {SL.src(base, 'eccc-daily')}
      WHERE kind = 'observation' AND variable IN ('temp_max', 'temp_min') AND value IS NOT NULL AND station_id IN {sid('eccc-daily')}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    labels = SL.lit([f"previous_day{l}" for l in leads])
    om = con.execute(f"""
      SELECT resort_id, model, period_label, variable, valid_start, value, elevation_m FROM {SL.src(base, 'open-meteo-previous-runs')}
      WHERE resort_id IN {ids} AND period_label IN {labels} AND variable IN ('precip', 'temp_min', 'temp_max', 'temp')
        AND model IN {SL.lit(SL.OM_MODELS)} AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, model, period_label, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    nb = con.execute(f"""
      SELECT resort_id, issued_at, variable, valid_start, valid_end, value FROM {SL.src(base, 'nbm')}
      WHERE resort_id IN {ids} AND parser_version = 'nbm-3' AND ({nbm_where})
        AND variable IN ('precip', 'snow_level_min', 'snow_level_max') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    for name, df in (("snotel daily", sn), ("bc-asws hourly", bc), ("eccc daily", ec), (f"om-prev days {min(leads)}-{max(leads)}", om),
                     (f"nbm ({nbm_where})", nb),
                     ("station temps snotel", tsn), ("station temps bc-asws", tbc), ("station temps eccc", tec)):
        log.append(f"{name}: {len(df)} rows")
    temps = pd.concat([x for x in (tsn, tbc, tec) if len(x)], ignore_index=True) if (len(tsn) or len(tbc) or len(tec)) \
        else pd.DataFrame(columns=["station_id", "variable", "period_label", "valid_start", "value"])
    return {"map": mp, "snotel": sn, "bc": bc, "eccc": ec, "om": om, "nbm": nb, "temps": temps, "log": log}


# ============================================================ report
def f2(x, nd=2):
    return "—" if x is None or (isinstance(x, float) and not np.isfinite(x)) else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def ci(c, nd=2):
    return f"[{f2(c[0], nd)}, {f2(c[1], nd)}]" if c else "—"


def report(res, sens, issued, log):
    L = ["# Sheet warm-day check (report only)", "",
         f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%MZ}. Public sources only. Gate in the script docstring, written "
         "before the run. Proxy = the sheet's arithmetic on archived Open-Meteo Previous Runs at mid. Truth = SNOTEL / BC pillow "
         "depth gain at strict pairs (<= 25 km, within 300 m of mid). Warm = observed day-mean at mid >= -1 C.", "", "## Inputs", ""]
    L += [f"- {x}" for x in log]
    L += ["", "## Verdicts (lead day 1, warm stratum)", "",
          "| range | verdict | warm resort-days (dates) | obs / sheet >= 10 cm | volume ratio [90%] | water ratio | FAR 10 cm [90%] | POD / CSI 10 cm | cold ratio [90%] | cold FAR 10 | warm ÷ cold [90%] |",
          "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in res:
        if r["lead"] != 1:
            continue
        w, c, k = r["warm"], r["cold"], r["ci90"]
        if not w:
            L.append(f"| {r['range']} | NOT ENOUGH DATA (no warm resort-days) | 0 | | | | | | | | |")
            continue
        t, tc = w["10"], (c or {}).get("10", {})
        L.append(f"| {r['range']} | {r['verdict']}{' — warm-specific' if r['warm_specific'] else ''} | {w['n']} ({r['warm_dates']}) | "
                 f"{t['obs_events']} / {t['fc_events']} | {f2(w['ratio'])} {ci(k['warm_ratio'])} | {f2(w.get('water_ratio'))} | "
                 f"{f2(t['far'])} {ci(k['warm_far10'])} | {f2(t['pod'])} / {f2(t['csi'])} | "
                 f"{f2((c or {}).get('ratio'))} {ci(k['cold_ratio'])} | {f2(tc.get('far'))} | {ci(k['warm_over_cold'])} |")
    thin = [f"- {r['range']}: {r['why_thin']}" for r in res if r["lead"] == 1 and r.get("why_thin")]
    if thin:
        L += ["", "Thin:"] + thin
    L += ["", "## All leads and thresholds (sheet)", "",
          "| range | lead | stratum | n (dates) | ratio | water ratio | ≥2.5 POD/FAR/CSI | ≥10 POD/FAR/CSI | ≥20 POD/FAR/CSI | Brier 0/1 at 2.5 / 10 / 20 |",
          "|---|---|---|---|---|---|---|---|---|---|"]
    for r in res:
        for st in ("warm", "cold"):
            s = r[st]
            if not s:
                continue
            p = lambda k: f"{f2(s[k]['pod'])}/{f2(s[k]['far'])}/{f2(s[k]['csi'])} ({s[k]['obs_events']})"  # noqa: E731
            L.append(f"| {r['range']} | {r['lead']} | {st} | {s['n']} ({r[st + '_dates']}) | {f2(s['ratio'])} | {f2(s.get('water_ratio'))} | "
                     f"{p('2.5')} | {p('10')} | {p('20')} | {f2(s['2.5']['brier01'], 3)} / {f2(s['10']['brier01'], 3)} / {f2(s['20']['brier01'], 3)} |")
    L += ["", "## Counterfactual: NBM's snow level as the rain/snow line (NOT shipped; warm stratum, days with an NBM line)", "",
          "| range | lead | days | sheet ratio / FAR10 / CSI10 | CF-veto ratio [90%] / FAR10 / CSI10 | veto−sheet CSI10 [90%] | veto−sheet FAR10 [90%] | CF-switch ratio [90%] / FAR10 / CSI10 | switch−sheet CSI10 [90%] | switch−sheet FAR10 [90%] | verdict veto / switch |",
          "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in res:
        if not r.get("cf_days"):
            continue
        s, v, w, k = r["cf_sheet_same_days"], r["cf_veto"], r["cf_switch"], r["ci90"]
        L.append(f"| {r['range']} | {r['lead']} | {r['cf_days']} | {f2(s['ratio'])} / {f2(s['10']['far'])} / {f2(s['10']['csi'])} | "
                 f"{f2(v['ratio'])} {ci(k.get('cf_veto_ratio'))} / {f2(v['10']['far'])} / {f2(v['10']['csi'])} | {ci(k.get('cf_veto_minus_sheet_csi10'))} | {ci(k.get('cf_veto_minus_sheet_far10'))} | "
                 f"{f2(w['ratio'])} {ci(k.get('cf_switch_ratio'))} / {f2(w['10']['far'])} / {f2(w['10']['csi'])} | {ci(k.get('cf_switch_minus_sheet_csi10'))} | {ci(k.get('cf_switch_minus_sheet_far10'))} | "
                 f"{r.get('cf_veto_verdict')}{' (clearly better)' if r.get('cf_veto_clearly_better') else ''} / "
                 f"{r.get('cf_switch_verdict')}{' (clearly better)' if r.get('cf_switch_clearly_better') else ''} |")
    L += ["", "## Sensitivities (lead 1, sheet, not gated)", "", "| range | variant | n (dates) | ratio | water ratio | ≥10 obs / fc | FAR 10 | CSI 10 |", "|---|---|---|---|---|---|---|---|"]
    for (rng, name), s in sens.items():
        if s:
            L.append(f"| {rng} | {name} | {s['n']} ({s['dates']}) | {f2(s['ratio'])} | {f2(s.get('water_ratio'))} | {s['10']['obs_events']} / {s['10']['fc_events']} | {f2(s['10']['far'])} | {f2(s['10']['csi'])} |")
    L += ["", "## As issued (git history of public/blend-forecast.json)", ""] + [f"- {x}" for x in issued]
    return "\n".join(L) + "\n"


# ============================================================ main
def main(argv):
    mode = argv[1]
    con, base = SL.connect(mode, argv[2:4] if mode == "r2" else argv[2:3])
    out = Path(argv[4] if mode == "r2" else argv[3])
    out.mkdir(parents=True, exist_ok=True)
    params = json.loads((ROOT / "public/blend.json").read_text())
    slr = json.loads((ROOT / "public/slr.json").read_text())
    meta = SL.resorts_meta()
    targets = sorted(set(sum(RANGES.values(), ())))
    missing = [r for r in targets if r not in meta]
    if missing:
        raise SystemExit(f"resorts not in resorts.json: {missing}")
    D = load(con, base, targets)
    log = list(D["log"])
    log.append(f"blend params {params.get('version')} (refit off per flags); slr {slr.get('version')}; warm cap promote "
               f"{slr.get('warm', {}).get('promote')}; hourly split promote {slr.get('hourly', {}).get('promote')}")
    mp = D["map"]
    mp_near = mp.sort_values("km").drop_duplicates(["source", "station_id"]).reset_index(drop=True)
    # forecasts
    z_fc = D["om"].groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan).to_dict()
    off = {r: (z_fc[r], meta[r]["mid_m"]) for r in z_fc if np.isfinite(z_fc[r]) and meta[r]["mid_m"] and abs(z_fc[r] - meta[r]["mid_m"]) > 50}
    log.append("forecast height = mid for every resort" if not off else f"WARNING forecast height differs from mid by > 50 m: {off}")
    md = om_model_days(D["om"], meta)
    fc = sheet_proxy(md, meta, params, slr, z_fc)
    if fc.empty:
        raise SystemExit("no proxy sheet days built: check the Previous Runs read")
    nbm_by_lead = {l: SL.nbm_days(D["nbm"], meta, l) for l in LEADS}
    fc = add_counterfactuals(fc, nbm_by_lead)
    log.append(f"proxy sheet resort-days by lead: {fc.groupby('lead').size().to_dict()}; with an NBM line: "
               f"{fc[fc.nbm_line.notna()].groupby('lead').size().to_dict()}")
    # truth
    sn = SL.snotel_days(D["snotel"], mp_near, meta, nbm_by_lead[1])
    sn_df, align, align_r = (sn if isinstance(sn, tuple) else (pd.DataFrame(), "n/a", {}))
    log.append(f"SNOTEL day alignment: {align} (gauge gain vs NBM day precip r: {align_r})")
    truth = pd.concat([x for x in (sn_df, SL.bc_days(D["bc"], mp_near, meta), SL.eccc_days(D["eccc"], mp_near, meta)) if len(x)],
                      ignore_index=True)
    tday = SL.station_tday(D["temps"], mp_near, meta)
    st = station_amounts(truth, tday)
    log.append(f"station-days: {len(st)}; classes {st.cls.value_counts(dropna=False).to_dict()}")
    strict, loose = make_pairs(mp, meta, STRICT_KM, STRICT_DZ), make_pairs(mp, meta, LOOSE_KM, LOOSE_DZ)
    cov = {}
    for rng, ids in RANGES.items():
        cov[rng] = {r: int(((strict.resort_id == r) & strict.source.isin(["snotel", "bc-asws"])).sum()) for r in ids}
    log.append(f"strict pillow pairs per resort: {cov}")
    rt = resort_truth(st, strict[strict.source.isin(["snotel", "bc-asws"])], meta, "pillow")
    rt_loose = resort_truth(st, loose[loose.source.isin(["snotel", "bc-asws"])], meta, "pillow")
    rt_eccc = resort_truth(st, strict[strict.source == "eccc-daily"], meta, "eccc")
    # W0: snow_level_check's warm-storm dates (any range station <= 30 km observing RAIN or MIXED, v2)
    ph = st[st.cls.isin(["rain", "mixed"])]          # resort_id here = the station's nearest target resort
    rng_of = {r: k for k, v in RANGES.items() for r in v}
    w0 = {(rng_of.get(r), d) for r, d in zip(ph.resort_id, ph.local_date)}

    def frame(truth_df, obs_col="obs"):
        j = fc.merge(truth_df, on=["resort_id", "local_date"], how="inner")
        j = j[j[obs_col].notna()].copy()
        if obs_col != "obs":
            j["obs"] = j[obs_col]
        j["range"] = j.resort_id.map(rng_of)
        j["stratum"] = np.where(j.T_mid_obs.isna(), "unknown", np.where(j.T_mid_obs >= WARM_T, "warm", "cold"))
        j["winter"] = [f"{d.year - (d.month < 7)}-{str(d.year - (d.month < 7) + 1)[2:]}" for d in j.local_date]
        return j

    J = frame(rt)
    res = []
    for i, (rng, ids) in enumerate(RANGES.items()):
        for lead in LEADS:
            g = J[(J.range == rng) & (J.lead == lead)]
            if g.empty:
                res.append({"range": rng, "lead": lead, "warm": None, "cold": None, "unknown": None, "warm_dates": 0, "cold_dates": 0,
                            "verdict": "NOT ENOUGH DATA", "why_thin": "no paired resort-days", "ci90": {}, "warm_specific": False, "cf_days": 0})
                continue
            res.append(range_lead(g, rng, lead, SEED + 10 * i + lead))
        print(f"scored {rng}")
    # sensitivities, lead 1
    sens = {}
    J1 = J[J.lead == 1]
    Js1 = frame(rt, "obs_s1"); Js1 = Js1[Js1.lead == 1]
    Jl = frame(rt_loose); Jl = Jl[Jl.lead == 1]
    Je = frame(rt_eccc); Je = Je[Je.lead == 1]
    for rng in RANGES:
        g = J1[J1.range == rng]
        sens[(rng, "primary (warm, strict)")] = warm_sens(g, mask=g.stratum == "warm")
        sens[(rng, "warm, 2025-26 only (out of sample for blend factors and warm cap)")] = warm_sens(g, mask=(g.stratum == "warm") & (g.winter == "2025-26"))
        sens[(rng, "warm, 2024-25 only")] = warm_sens(g, mask=(g.stratum == "warm") & (g.winter == "2024-25"))
        s1 = Js1[Js1.range == rng]
        sens[(rng, "warm, unconfirmed counted as 0")] = warm_sens(s1, mask=s1.stratum == "warm")
        gl = Jl[Jl.range == rng]
        sens[(rng, "warm, loose pairs (<= 30 km, 500 m)")] = warm_sens(gl, mask=gl.stratum == "warm")
        sens[(rng, "W0: snow_level_check warm dates")] = warm_sens(g, mask=np.array([(rng, d) in w0 for d in g.local_date], bool))
        sens[(rng, "W2: forecast-warm (sheet t >= -1 C)")] = warm_sens(g, mask=g.t >= WARM_T)
        sens[(rng, "W2 complement: forecast-cold (sheet t < -1 C)")] = warm_sens(g, mask=g.t < WARM_T)
        sens[(rng, "unknown temperature (neither stratum)")] = warm_sens(g, mask=g.stratum == "unknown")
        ge = Je[Je.range == rng]
        if len(ge):
            sens[(rng, "ECCC manual snowfall truth, warm (separate truth)")] = warm_sens(ge, mask=ge.stratum == "warm")
            sens[(rng, "ECCC manual snowfall truth, cold")] = warm_sens(ge, mask=ge.stratum == "cold")
    # as issued
    iss, n_files = as_issued()
    issued = [f"files in git history: {n_files}; resort-date-leads: {len(iss)}" +
              (f"; dates {iss.local_date.min()} to {iss.local_date.max()}" if len(iss) else "")]
    if len(iss):
        cmp_ = iss.merge(fc, on=["resort_id", "local_date", "lead"], how="inner")
        cmp_ = cmp_[cmp_.resort_id.map(rng_of).notna()]
        for lead in LEADS:
            c = cmp_[cmp_.lead == lead]
            if len(c):
                agree = float(((c.issued_snow >= 2.5) == (c.sheet >= 2.5)).mean())
                issued.append(f"lead {lead}: as-issued vs proxy on {len(c)} resort-days: snow sums {c.issued_snow.sum():.0f} vs "
                              f"{c.sheet.sum():.0f} cm, median |diff| {float((c.issued_snow - c.sheet).abs().median()):.1f} cm, "
                              f"p90 |diff| {float((c.issued_snow - c.sheet).abs().quantile(0.9)):.1f} cm, same >= 2.5 cm call {agree:.0%}, "
                              f"t diff median {float((c.issued_t - c.t).median()):+.2f} C, water ratio {c.issued_water.sum() / max(c.water.sum(), 1e-9):.2f}")
        ji = iss.merge(rt, on=["resort_id", "local_date"], how="inner")
        ji = ji[ji.obs.notna() & ji.resort_id.map(rng_of).notna()]
        ji["stratum"] = np.where(ji.T_mid_obs.isna(), "unknown", np.where(ji.T_mid_obs >= WARM_T, "warm", "cold"))
        for (lead, stt), g in ji.groupby(["lead", "stratum"]):
            s = scores(g.issued_snow, g.obs)
            issued.append(f"as issued vs truth, lead {lead}, {stt}: {s['n']} resort-days ({g.local_date.nunique()} dates, "
                          f"{g.resort_id.nunique()} resorts), ratio {f2(s['ratio'])}, >= 10 cm obs/fc {s['10']['obs_events']}/{s['10']['fc_events']} "
                          f"(NOT ENOUGH DATA for any verdict)")
    txt = report(res, sens, issued, log)
    if any(p in txt.lower() for p in PAID):
        raise SystemExit("report names a paid source; refusing to write it")
    (out / "sheet_warm_report.md").write_text(txt)
    (out / "sheet_warm.json").write_text(json.dumps({"results": res, "sensitivities": {f"{a} | {b}": v for (a, b), v in sens.items()}},
                                                    indent=1, default=str))
    J.to_csv(out / "resort_days.csv", index=False)
    print(txt)
    return res, sens


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "allstrata":
        main_allstrata(sys.argv)
    else:
        main(sys.argv)
