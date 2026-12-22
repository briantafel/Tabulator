#!/usr/bin/env python3
"""Snow-level check for the regional map (plan-regional-multiregion-2026-12-06, steps 4 and 5.2). Report only.

    python3 scripts/verify/snow_level_check.py r2 <bucket> <account_id> <outDir>     # CI: reads the archive in place
    python3 scripts/verify/snow_level_check.py local <archiveDir> <outDir>          # same, from a local archive/ tree

Writes snow_level_report.md, snow_level.json, station_days.csv (every scored station-day) and blend_proxy_days.csv
(per resort-day water / t / snow at lead 1, the input of scripts/maps/regional_dryrun.py). Public sources only:
Open-Meteo Previous Runs (ECMWF, GFS, GEM), NBM, SNOTEL, BC ASWS pillows, ECCC daily. The script refuses to read or
name a paid source.

WHAT IS COMPARED (per local storm day, per station at its own height, lead day 1)
  ours  the regional map's rain/snow line, anchor.height_profile's rule: the blend's precipitation-weighted daily 2 m
        temperature t at the forecast point (height z_fc), moved to height z at LAPSE 0.0065 C/m; snow where
        t - 0.0065 (z - z_fc) <= 2 C (blend/lib.js RAIN_ABOVE_C), rain above. Equivalent line: z_fc + (t - 2) / 0.0065.
        t is rebuilt from the archive the way blend/lib.js builds it: each model's (ECMWF, GFS, GEM; Open-Meteo Previous
        Runs, previous_day1) precipitation-weighted day temperature, equal-weight mean over the models present (>= 2).
        6-hour blocks weight the hourly temperatures (hourly rows where archived, else the block's (min + max) / 2).
  nbm   NBM's own snow level (archived snow_level_min / max per 6 h block): the day's line is the precipitation-weighted
        mean of the blocks' (min + max) / 2, weights = NBM's block precipitation (plain mean on a dry NBM day). Cycle: 12z
        of the UTC date before the local day (lead ~20-44 h, the same "day 1" as previous_day1). Snow where z >= line.

OBSERVED PHASE at a station (a wet station-day = gauge precipitation P >= 5 mm)
  SNOTEL / BC pillows: P = gauge (precip_accum) gain, dH = snow depth change over the local day.
      SNOW  dH >= max(2 cm, 0.3 x P)       (new snow that survives the day's settling)
      RAIN  dH <= 0                          (5 mm or more fell and the depth did not rise: rain, or snow that melted)
      otherwise MIXED (not scored, counted). No depth reading = not classified.
  ECCC manual stations: P = total_precip, S = total_snow (cm).
      SNOW  S >= 0.6 x P    RAIN  S <= 0.1 x P    otherwise MIXED. Automatic stations (no total_snow) use the depth rule.
  Days with a sensor fault (|dSWE| or |dH| > 150, P > 150) are dropped.

  AMENDMENT v2 (2026-12-07, after the first run 47844369138 and BEFORE any v2 number): the v1 RAIN rule ("depth did not rise")
  is not credible as truth. Tahoe SNOTEL stations at 1,981-2,685 m came out with 493 RAIN vs 443 SNOW station-days on warm dates,
  and 38 % of all their wet days as rain; midnight-to-midnight settling of a deep pack (and gauge noise) turns snow days into
  "no rise". A truth biased toward rain favours whichever line sits higher, so the v1 comparison cannot be used. v2 adds the
  station's own temperature; the SNOW rule, the ECCC manual rule, the forecasts and every gate threshold are unchanged:
      RAIN  dH <= 0 AND the station's day-mean temperature >= 1.0 C (hourly mean over >= 18 h; else (max + min) / 2)
      dH <= 0 with a day-mean below 1.0 C = UNCONFIRMED (not scored, counted); no temperature = not classified.
      ECCC automatic stations: the same, with (temp_max + temp_min) / 2.
  v1 results stay in the report, marked invalid, so the change is visible.

GATES, written 2026-12-07 BEFORE any number was computed
  Population: station-days with observed SNOW or RAIN, on the range's WARM-STORM DATES (a date on which at least one of the
  range's stations observed RAIN or MIXED). Cold storms are excluded on purpose: every line gets them right, and they
  would bury the days that decide the question. All-days scores are reported beside, not gated.
  Event = "snow at this station". Contingency: hits (both snow), false alarms (line says snow, rain observed), misses
  (line says rain, snow observed), correct negatives.
  ENOUGH DATA: >= 40 RAIN and >= 40 SNOW station-days, on >= 10 distinct warm-storm dates. Fewer = NOT ENOUGH DATA,
      nothing claimed; the report says how many more dates are needed at the observed rate.
  PASS (the line is good enough to switch the range's map on):
      FAR <= 0.15   at most 1 in 7 station-days the map paints snow on was rain (the visible error: snow drawn on a
                    slope that got rain)
      POD >= 0.85   the map keeps at least 85 % of the snow that fell (zeroing real snow hides the storm's best terrain)
      and NBM's line is not CLEARLY better (below).
  NBM CLEARLY BETTER: HSS(nbm) - HSS(ours) 5th percentile > 0 (90 % bootstrap over 7-day date blocks, 1000 resamples,
      fixed seed) on the same station-days. Then the verdict is FAIL (use NBM's line) if NBM's line passes FAR/POD itself,
      else FAIL (neither line).
  Plan step 4.1 (line agreement, reported, not a pass/fail on its own): median |ours - nbm| on wet forecast days under
      300 m.
  Thresholds are judgment, set from what the map must not do; they are stated before the run and not tuned after it.

CANADA WATER (plan step 5.2): NBM day-1 precipitation vs BC pillow and ECCC gauge water at Canadian resorts, with GEM
(Open-Meteo, previous_day1) and HRDPS (archived live since 2026-11-18, if any rows) on the same days. Volume ratio
sum(forecast) / sum(observed) over all paired days, CSI at 10 mm. Report only, no gate here: the regional map uses NBM's
PATTERN only (amounts come from the blend), so a uniform low bias cancels in the anchor; the gate for Canada is the
hidden-day dry run (scripts/maps/regional_dryrun.py).
"""
from __future__ import annotations

import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
LAPSE = 0.0065
RAIN_ABOVE_C = 2.0
RAIN_T_MIN_C = 1.0   # v2: a no-rise wet day is RAIN only if the station's day-mean temperature reached this
TRUTH_VERSION = 2
WET_MM = 5.0
FAULT = 150.0
SNOW_DH_MIN, SNOW_DH_PER_MM = 2.0, 0.3
ECCC_SNOW_FRAC, ECCC_RAIN_FRAC = 0.6, 0.1
MIN_RAIN, MIN_SNOW, MIN_DATES = 40, 40, 10
FAR_MAX, POD_MIN = 0.15, 0.85
AGREE_M = 300.0
N_BOOT, BLOCK_DAYS, SEED = 1000, 7, 20261207
OM_MODELS = ("ecmwf_ifs025", "gfs_seamless", "gem_seamless")
RANGES = {
    "Cascades": ("mt-baker", "stevens-pass", "crystal", "mt-bachelor"),
    "Coast": ("whistler", "cypress"),
    "Tahoe": ("palisades", "northstar", "homewood", "sugar-bowl", "heavenly", "kirkwood", "sierra-at-tahoe", "mt-rose"),
}
PAID = ("snow-forecast", "snowforecast")
# ECCC days are local STANDARD time; a fixed-offset zone gives the right date all winter.
LST = {"America/Vancouver": "Etc/GMT+8", "America/Los_Angeles": "Etc/GMT+8", "America/Edmonton": "Etc/GMT+7"}


# ============================================================ pure parts (tested in test_snow_level_check.py)
def _ok(x):
    return x is not None and np.isfinite(x)


def classify_pillow(P, dH, T=None, version=TRUTH_VERSION):
    """'snow' / 'rain' / 'mixed' / 'unconfirmed' / None for a pillow or SNOTEL station-day. P mm gauge gain, dH cm depth
    change, T the station's day-mean temperature (C). v1 = the pre-registered rule; v2 = the amendment (rain needs T >= 1 C)."""
    if not _ok(P) or P < WET_MM or P > FAULT:
        return None
    if not _ok(dH) or abs(dH) > FAULT:
        return None
    if dH >= max(SNOW_DH_MIN, SNOW_DH_PER_MM * P):
        return "snow"
    if dH <= 0:
        if version == 1:
            return "rain"
        if not _ok(T):
            return None
        return "rain" if T >= RAIN_T_MIN_C else "unconfirmed"
    return "mixed"


def classify_eccc(P, S, dH=None, T=None, version=TRUTH_VERSION):
    """ECCC: manual stations by snowfall / precipitation; automatic ones (no snowfall) by the depth rule."""
    if not _ok(P) or P < WET_MM or P > FAULT:
        return None
    if not _ok(S):
        return classify_pillow(P, dH, T, version)
    if S >= ECCC_SNOW_FRAC * P:
        return "snow"
    if S <= ECCC_RAIN_FRAC * P:
        return "rain"
    return "mixed"


def ours_snow_at(t_c, z_fc, z):
    """The map's rule: snow at height z when the blend's day temperature moved there is <= 2 C."""
    return (t_c - LAPSE * (z - z_fc)) <= RAIN_ABOVE_C


def ours_line(t_c, z_fc):
    return z_fc + (t_c - RAIN_ABOVE_C) / LAPSE


def day_t(blocks):
    """blocks: list of (precip_mm, block_temp_c). Precipitation-weighted mean, plain mean on a dry day (blend/lib.js)."""
    p = np.array([b[0] for b in blocks], float)
    t = np.array([b[1] for b in blocks], float)
    if not len(p) or not (np.isfinite(p).all() and np.isfinite(t).all()):
        return None
    return float((p * t).sum() / p.sum()) if p.sum() > 0 else float(t.mean())


def nbm_day_line(blocks):
    """blocks: list of (precip_mm, snow_level_min, snow_level_max). Needs >= 2 blocks with a snow level."""
    have = [(p, (lo + hi) / 2) for p, lo, hi in blocks if np.isfinite(lo) and np.isfinite(hi)]
    if len(have) < 2:
        return None
    p = np.array([h[0] if np.isfinite(h[0]) else 0.0 for h in have])
    s = np.array([h[1] for h in have])
    return float((p * s).sum() / p.sum()) if p.sum() > 0.5 else float(s.mean())


def table(pred, obs):
    """pred/obs boolean arrays (snow = True) → dict of counts and scores."""
    pred, obs = np.asarray(pred, bool), np.asarray(obs, bool)
    h = int((pred & obs).sum()); f = int((pred & ~obs).sum()); m = int((~pred & obs).sum()); c = int((~pred & ~obs).sum())
    n = h + f + m + c
    pod = h / (h + m) if h + m else float("nan")
    far = f / (h + f) if h + f else float("nan")
    csi = h / (h + f + m) if h + f + m else float("nan")
    rain_csi = c / (c + f + m) if c + f + m else float("nan")
    exp = ((h + m) * (h + f) + (c + m) * (c + f)) / n if n else float("nan")
    hss = (h + c - exp) / (n - exp) if n and n != exp else float("nan")
    return {"n": n, "hits": h, "false_alarms": f, "misses": m, "correct_rain": c, "pod": pod, "far": far, "csi": csi,
            "rain_csi": rain_csi, "hss": hss}


def boot_hss_diff(df, a_col, b_col, seed=SEED):
    """90 % range of HSS(b) - HSS(a) over 7-day date blocks. df has local_date, obs_snow, a_col, b_col (bool)."""
    if df.empty:
        return (float("nan"), float("nan"), float("nan"))
    d = pd.to_datetime(df["local_date"]).values.astype("datetime64[D]").astype(np.int64)
    blk = d // BLOCK_DAYS
    ub, inv = np.unique(blk, return_inverse=True)
    groups = [np.where(inv == i)[0] for i in range(len(ub))]
    o, a, b = df["obs_snow"].values.astype(bool), df[a_col].values.astype(bool), df[b_col].values.astype(bool)
    base = table(b, o)["hss"] - table(a, o)["hss"]
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(N_BOOT):
        idx = np.concatenate([groups[i] for i in rng.integers(0, len(groups), len(groups))])
        out.append(table(b[idx], o[idx])["hss"] - table(a[idx], o[idx])["hss"])
    out = np.array(out)
    out = out[np.isfinite(out)]
    if not len(out):
        return (base, float("nan"), float("nan"))
    return (base, float(np.percentile(out, 5)), float(np.percentile(out, 95)))


def verdict(sd):
    """sd: scored station-days of ONE range on its warm-storm dates (obs in snow/rain, ours_snow, nbm_snow may be NaN)."""
    rain = int((sd["obs"] == "rain").sum()); snow = int((sd["obs"] == "snow").sum()); dates = int(sd["local_date"].nunique())
    out = {"rain_station_days": rain, "snow_station_days": snow, "warm_dates": dates}
    out["ours"] = table(sd["ours_snow"].values, sd["obs_snow"].values) if len(sd) else table([], [])
    both = sd[sd["nbm_snow"].notna()].copy()
    out["paired_with_nbm"] = int(len(both))
    if len(both):
        both["nbm_b"] = both["nbm_snow"].astype(bool)
        both["ours_b"] = both["ours_snow"].astype(bool)
        out["ours_on_nbm_days"] = table(both["ours_b"].values, both["obs_snow"].values)
        out["nbm"] = table(both["nbm_b"].values, both["obs_snow"].values)
        out["hss_nbm_minus_ours"] = boot_hss_diff(both, "ours_b", "nbm_b")
    enough = rain >= MIN_RAIN and snow >= MIN_SNOW and dates >= MIN_DATES
    if not enough:
        need = []
        if dates:
            per_date_rain = max(rain / dates, 1e-9)
            need_dates = max(MIN_DATES, math.ceil(MIN_RAIN / per_date_rain), math.ceil(MIN_SNOW / max(snow / dates, 1e-9)))
            need.append(f"~{need_dates} warm-storm dates at the observed rate ({rain / dates:.1f} rain and {snow / dates:.1f} snow station-days per date); have {dates}")
        else:
            need.append(f">= {MIN_DATES} warm-storm dates with >= {MIN_RAIN} rain station-days; have none")
        out.update(verdict="NOT ENOUGH DATA", why="; ".join(need))
        return out
    o = out["ours"]
    ours_ok = o["far"] <= FAR_MAX and o["pod"] >= POD_MIN
    nbm_better = nbm_ok = False
    if "nbm" in out and out["paired_with_nbm"] >= MIN_RAIN + MIN_SNOW:
        lo = out["hss_nbm_minus_ours"][1]
        nbm_better = bool(np.isfinite(lo) and lo > 0)
        nbm_ok = out["nbm"]["far"] <= FAR_MAX and out["nbm"]["pod"] >= POD_MIN
    if nbm_better:
        out.update(verdict="FAIL (NBM's line clearly better" + (", and it passes: use it)" if nbm_ok else "; neither passes)"))
    elif ours_ok:
        out.update(verdict="PASS")
    else:
        out.update(verdict="FAIL" + (" (NBM's line passes but is not clearly better)" if nbm_ok else ""))
    out["why"] = f"ours FAR {o['far']:.2f} (max {FAR_MAX}), POD {o['pod']:.2f} (min {POD_MIN})"
    return out


# ============================================================ archive reads
def connect(mode, args):
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    if mode == "r2":
        import os
        bucket, acct = args[0], args[1]
        con.execute("INSTALL httpfs; LOAD httpfs;")
        con.execute(f"SET s3_region='auto'; SET s3_endpoint='{acct}.r2.cloudflarestorage.com'; SET s3_url_style='path';")
        con.execute(f"SET s3_access_key_id='{os.environ['AWS_ACCESS_KEY_ID']}'; SET s3_secret_access_key='{os.environ['AWS_SECRET_ACCESS_KEY']}';")
        base = f"s3://{bucket}/archive"
    else:
        base = str(Path(args[0]).resolve())
    return con, base


def src(base, source):
    if any(p in source for p in PAID):
        raise SystemExit(f"refusing to read a paid source ({source})")
    return f"read_parquet('{base}/source={source}/**/*.parquet', union_by_name = true, hive_partitioning = false)"


def resorts_meta():
    rs = json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]
    mid = json.loads((ROOT / "src/data/sf-elevations.json").read_text())
    out = {}
    for r in rs:
        if r.get("archiveOnly"):
            continue
        out[r["id"]] = {"tz": r["tz"], "region": r.get("region"), "latlon": r.get("latlon") or r.get("nws"), "mid_m": mid.get(r["id"])}
    return out


def lit(xs):
    return "(" + ", ".join(f"'{x}'" for x in xs) + ")"


def load(con, base, resorts):
    """→ dict of DataFrames. Everything filtered to `resorts` (ids) and their mapped stations."""
    ids = lit(resorts)
    log = []
    # ---- station mapping (which stations sit within 30-35 km of these resorts, and their heights)
    mp = con.execute(f"""
      SELECT source, resort_id, station_id, arg_max(value, fetched_at) AS km, arg_max(elevation_m, fetched_at) AS z,
             arg_max(value_text, fetched_at) AS name
      FROM (SELECT source, resort_id, station_id, variable, value, elevation_m, value_text, fetched_at, parser_version FROM {src(base, 'snotel')} WHERE kind = 'mapping'
            UNION ALL BY NAME
            SELECT source, resort_id, station_id, variable, value, elevation_m, value_text, fetched_at, parser_version FROM {src(base, 'bc-asws')} WHERE kind = 'mapping'
            UNION ALL BY NAME
            SELECT source, resort_id, station_id, variable, value, elevation_m, value_text, fetched_at, parser_version FROM {src(base, 'eccc-daily')}
            WHERE kind = 'mapping' AND parser_version IN ('eccc-daily-2', 'eccc-daily-history-2'))
      WHERE variable = 'candidate_distance' AND resort_id IN {ids} AND elevation_m IS NOT NULL
      GROUP BY ALL""").df()
    # each station belongs to its nearest target resort
    mp = mp.sort_values("km").drop_duplicates(["source", "station_id"]).reset_index(drop=True)
    log.append(f"stations mapped: {len(mp)} ({mp.groupby('source').size().to_dict()})")
    sn_ids = lit(mp.loc[mp.source == "snotel", "station_id"]) if (mp.source == "snotel").any() else "('')"
    bc_ids = lit(mp.loc[mp.source == "bc-asws", "station_id"]) if (mp.source == "bc-asws").any() else "('')"
    ec_ids = lit(mp.loc[mp.source == "eccc-daily", "station_id"]) if (mp.source == "eccc-daily").any() else "('')"
    sn = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {src(base, 'snotel')}
      WHERE kind = 'observation' AND period_label = 'daily' AND variable IN ('swe', 'snow_depth', 'precip_accum')
        AND value IS NOT NULL AND station_id IN {sn_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    bc = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {src(base, 'bc-asws')}
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable IN ('swe', 'snow_depth', 'precip_accum')
        AND value IS NOT NULL AND station_id IN {bc_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    ec = con.execute(f"""
      SELECT station_id, variable, valid_start, value FROM {src(base, 'eccc-daily')}
      WHERE kind = 'observation' AND variable IN ('total_precip', 'total_snow', 'snow_depth')
        AND value IS NOT NULL AND station_id IN {ec_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    # station temperatures (amendment v2): hourly where archived, daily high / low otherwise
    tsn = con.execute(f"""
      SELECT station_id, variable, period_label, valid_start, value FROM {src(base, 'snotel')}
      WHERE kind = 'observation' AND ((variable = 'temp' AND period_label = 'hourly') OR (variable IN ('temp_max', 'temp_min') AND period_label = 'daily'))
        AND value IS NOT NULL AND station_id IN {sn_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, period_label, valid_start ORDER BY fetched_at DESC) = 1""").df()
    tbc = con.execute(f"""
      SELECT station_id, variable, 'hourly' AS period_label, valid_start, value FROM {src(base, 'bc-asws')}
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable = 'temp' AND value IS NOT NULL AND station_id IN {bc_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, valid_start ORDER BY fetched_at DESC) = 1""").df()
    tec = con.execute(f"""
      SELECT station_id, variable, 'daily' AS period_label, valid_start, value FROM {src(base, 'eccc-daily')}
      WHERE kind = 'observation' AND variable IN ('temp_max', 'temp_min') AND value IS NOT NULL AND station_id IN {ec_ids}
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    om = con.execute(f"""
      SELECT resort_id, model, variable, valid_start, valid_end, value, elevation_m FROM {src(base, 'open-meteo-previous-runs')}
      WHERE resort_id IN {ids} AND period_label = 'previous_day1' AND variable IN ('precip', 'temp_min', 'temp_max', 'temp')
        AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, model, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    nb = con.execute(f"""
      SELECT resort_id, issued_at, variable, valid_start, valid_end, value FROM {src(base, 'nbm')}
      WHERE resort_id IN {ids} AND parser_version = 'nbm-3' AND hour(issued_at) IN (0, 12)
        AND variable IN ('precip', 'snow_level_min', 'snow_level_max') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    try:
        hr = con.execute(f"""
          SELECT resort_id, issued_at, valid_start, valid_end, value FROM {src(base, 'msc-hrdps')}
          WHERE resort_id IN {ids} AND variable = 'precip' AND value IS NOT NULL
          QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, valid_start ORDER BY fetched_at DESC) = 1""").df()
    except Exception as e:  # noqa: BLE001 - HRDPS is optional context; say so
        hr = pd.DataFrame(columns=["resort_id", "issued_at", "valid_start", "valid_end", "value"])
        log.append(f"HRDPS not read: {str(e)[:120]}")
    for name, df in (("snotel daily", sn), ("bc-asws hourly", bc), ("eccc daily", ec), ("om-prev day1", om), ("nbm", nb), ("hrdps", hr),
                     ("station temps snotel", tsn), ("station temps bc-asws", tbc), ("station temps eccc", tec)):
        log.append(f"{name}: {len(df)} rows")
    return {"map": mp, "snotel": sn, "bc": bc, "eccc": ec, "om": om, "nbm": nb, "hrdps": hr, "log": log,
            "temps": pd.concat([x for x in (tsn, tbc, tec) if len(x)], ignore_index=True) if (len(tsn) or len(tbc) or len(tec))
            else pd.DataFrame(columns=["station_id", "variable", "period_label", "valid_start", "value"])}


def station_tday(temps, mp, meta):
    """→ station_id, local_date, T: day-mean of hourly readings (>= 18 of them) on the resort's local day, else the
    day's (max + min) / 2. ECCC daily rows are dated in local standard time like their precipitation."""
    if temps.empty:
        return pd.DataFrame(columns=["station_id", "local_date", "T"])
    m = mp.drop_duplicates("station_id").set_index("station_id")
    t = temps.copy()
    t["resort_id"] = t.station_id.map(m.resort_id)
    t["src"] = t.station_id.map(m.source)
    t = t[t.resort_id.notna()]
    def ldate(v, r, s):
        tz = meta[r]["tz"]
        if s == "eccc-daily":
            tz = LST.get(tz, tz)
            return (_utc(v) + pd.Timedelta(hours=1)).tz_convert(tz).date()
        return (_utc(v) + pd.Timedelta(hours=1 if s == "snotel" else 0)).tz_convert(tz).date()
    t["local_date"] = [ldate(v, r, s) for v, r, s in zip(t.valid_start, t.resort_id, t.src)]
    h = t[t.period_label == "hourly"].groupby(["station_id", "local_date"])["value"].agg(["mean", "count"]).reset_index()
    h = h[h["count"] >= 18].rename(columns={"mean": "T_h"})[["station_id", "local_date", "T_h"]]
    d = t[t.period_label == "daily"].pivot_table(index=["station_id", "local_date"], columns="variable", values="value", aggfunc="last").reset_index()
    for v in ("temp_max", "temp_min"):
        if v not in d:
            d[v] = np.nan
    d["T_d"] = (d.temp_max + d.temp_min) / 2
    out = h.merge(d[["station_id", "local_date", "T_d"]], on=["station_id", "local_date"], how="outer")
    out["T"] = out.T_h.where(out.T_h.notna(), out.T_d)
    return out[["station_id", "local_date", "T"]]


# ============================================================ station-day truth
def _utc(v):
    t = pd.Timestamp(v)
    return t.tz_localize("UTC") if t.tzinfo is None else t.tz_convert("UTC")


def _local(ts, tz):
    return pd.to_datetime(ts, utc=True).dt.tz_convert(tz)


def snotel_days(sn, mp, meta, nbm_daily):
    """Daily gains at SNOTEL stations. Which end of the date the reading belongs to is decided by the data (build.py's
    test): correlation of the gauge gain with NBM's day precipitation at the station's resort, start vs end."""
    if sn.empty:
        return pd.DataFrame()
    m = mp[mp.source == "snotel"].set_index("station_id")
    sn = sn.copy()
    sn["resort_id"] = sn.station_id.map(m.resort_id)
    sn["tz"] = sn.resort_id.map(lambda r: meta[r]["tz"])
    sn["obs_date"] = [ (_utc(v) + pd.Timedelta(hours=1)).tz_convert(tz).date() for v, tz in zip(sn.valid_start, sn.tz)]
    w = sn.pivot_table(index=["station_id", "resort_id", "obs_date"], columns="variable", values="value", aggfunc="last").reset_index()
    w = w.sort_values(["station_id", "obs_date"])
    out = {}
    for align in ("start", "end"):
        g = w.groupby("station_id")
        nxt = g.shift(-1) if align == "start" else g.shift(1)
        dd = (pd.to_datetime(nxt.obs_date) - pd.to_datetime(w.obs_date)).dt.days
        ok = dd == (1 if align == "start" else -1)
        x = w[["station_id", "resort_id", "obs_date"]].copy()
        for v in ("swe", "snow_depth", "precip_accum"):
            if v not in w:
                w[v] = np.nan
            diff = (nxt[v] - w[v]) if align == "start" else (w[v] - nxt[v])
            x["d_" + v] = np.where(ok, diff, np.nan)
        x["dH"] = x.pop("d_snow_depth")  # snotel.js stores metric: depth cm, SWE and gauge mm
        out[align] = x
    best, rs = "start", {}
    if nbm_daily is not None and len(nbm_daily):
        for a, x in out.items():
            j = x.merge(nbm_daily, left_on=["resort_id", "obs_date"], right_on=["resort_id", "local_date"])
            rs[a] = j["d_precip_accum"].corr(j["nbm_precip"]) if len(j) > 30 else float("nan")
        if np.isfinite(rs.get("end", np.nan)) and rs["end"] > rs.get("start", -1):
            best = "end"
    x = out[best].rename(columns={"obs_date": "local_date", "d_precip_accum": "P", "d_swe": "dSWE"})
    x["network"] = "snotel"
    return x, best, rs


def bc_days(bc, mp, meta):
    if bc.empty:
        return pd.DataFrame()
    m = mp[mp.source == "bc-asws"].set_index("station_id")
    bc = bc.copy()
    bc["resort_id"] = bc.station_id.map(m.resort_id)
    rows = []
    for (sid, rid), g in bc.groupby(["station_id", "resort_id"]):
        tz = meta[rid]["tz"]
        loc = _local(g.valid_start, tz)
        g = g.assign(h=loc.dt.hour.values, d=(loc + pd.Timedelta(minutes=90)).dt.date.values)
        g = g[g.h.isin([23, 0, 1])]
        day = g.groupby(["variable", "d"])["value"].agg(["median", "count"]).reset_index()
        day = day[day["count"] >= 2].pivot(index="d", columns="variable", values="median").sort_index()
        for v in ("swe", "snow_depth", "precip_accum"):
            if v not in day:
                day[v] = np.nan
        idx = pd.to_datetime(pd.Series(day.index))
        nxt = day.shift(-1)
        ok = ((idx.shift(-1) - idx).dt.days == 1).values
        x = pd.DataFrame({"station_id": sid, "resort_id": rid, "local_date": day.index,
                          "P": np.where(ok, nxt.precip_accum.values - day.precip_accum.values, np.nan),
                          "dSWE": np.where(ok, nxt.swe.values - day.swe.values, np.nan),
                          "dH": np.where(ok, nxt.snow_depth.values - day.snow_depth.values, np.nan)})
        rows.append(x)
    x = pd.concat(rows, ignore_index=True) if rows else pd.DataFrame()
    if len(x):
        x["network"] = "bc-asws"
    return x


def eccc_days(ec, mp, meta):
    if ec.empty:
        return pd.DataFrame()
    m = mp[mp.source == "eccc-daily"].set_index("station_id")
    ec = ec.copy()
    ec["resort_id"] = ec.station_id.map(m.resort_id)
    ec["local_date"] = [(_utc(v) + pd.Timedelta(hours=1)).tz_convert(LST.get(meta[r]["tz"], meta[r]["tz"])).date()
                        for v, r in zip(ec.valid_start, ec.resort_id)]
    w = ec.pivot_table(index=["station_id", "resort_id", "local_date"], columns="variable", values="value", aggfunc="last").reset_index()
    for v in ("total_precip", "total_snow", "snow_depth"):
        if v not in w:
            w[v] = np.nan
    w = w.sort_values(["station_id", "local_date"])
    nxt = w.groupby("station_id").shift(-1)
    ok = (pd.to_datetime(nxt.local_date) - pd.to_datetime(w.local_date)).dt.days == 1
    # ECCC snow on ground is read at the observation time (morning): the change over day D is D+1's reading minus D's.
    # Only automatic stations (no snowfall field) use it.
    w["dH"] = np.where(ok, nxt.snow_depth - w.snow_depth, np.nan)
    x = w.rename(columns={"total_precip": "P", "total_snow": "S"})[["station_id", "resort_id", "local_date", "P", "S", "dH"]]
    x["network"] = "eccc"
    return x


# ============================================================ forecasts per resort-day
def om_blocks(om):
    """Previous Runs rows of ONE lead -> one row per resort, model and 6-hour block (vs): precip, temp_min, temp_max, tb (the block's
    temperature: hourly mean where >= 4 hours are archived, else (min + max) / 2)."""
    om = om.copy()
    om["vs"] = pd.to_datetime(om.valid_start, utc=True)
    hourly = om[om.variable == "temp"]
    blocks = om[om.variable != "temp"].pivot_table(index=["resort_id", "model", "vs"], columns="variable", values="value", aggfunc="last").reset_index()
    if not hourly.empty:
        hourly = hourly.assign(bs=hourly.vs.dt.floor("6h"))
        hm = hourly.groupby(["resort_id", "model", "bs"])["value"].agg(["mean", "count"]).reset_index()
        hm = hm[hm["count"] >= 4].rename(columns={"bs": "vs", "mean": "t_hourly"})[["resort_id", "model", "vs", "t_hourly"]]
        blocks = blocks.merge(hm, on=["resort_id", "model", "vs"], how="left")
    else:
        blocks["t_hourly"] = np.nan
    blocks["tb"] = blocks.t_hourly.where(blocks.t_hourly.notna(), (blocks.temp_min + blocks.temp_max) / 2)
    return blocks


def om_days(om, meta):
    """→ resort_id, local_date, t (blend-style day temperature), water (mean of models), models, z_fc."""
    if om.empty:
        return pd.DataFrame(columns=["resort_id", "local_date", "t", "water", "models", "z_fc"])
    blocks = om_blocks(om)
    blocks["local_date"] = [ (v + pd.Timedelta(hours=3)).tz_convert(meta[r]["tz"]).date() for v, r in zip(blocks.vs, blocks.resort_id)]
    z = om.groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan)
    per = []
    for (rid, model, d), g in blocks.groupby(["resort_id", "model", "local_date"]):
        if len(g) != 4 or g.precip.isna().any() or g.tb.isna().any():
            continue
        per.append((rid, model, d, day_t(list(zip(g.precip, g.tb))), float(g.precip.sum())))
    p = pd.DataFrame(per, columns=["resort_id", "model", "local_date", "t", "water"])
    if p.empty:
        return pd.DataFrame(columns=["resort_id", "local_date", "t", "water", "models", "z_fc"])
    d = p.groupby(["resort_id", "local_date"]).agg(t=("t", "mean"), water=("water", "mean"), models=("model", "nunique")).reset_index()
    d = d[d.models >= 2]
    d["z_fc"] = d.resort_id.map(z)
    d["z_fc"] = d.z_fc.fillna(d.resort_id.map(lambda r: meta[r]["mid_m"]))
    return d


def nbm_days(nb, meta, lead_days=1):
    """→ resort_id, local_date, nbm_line (m), nbm_precip (mm), cycle. Cycle = 12z of the UTC date lead_days before."""
    if nb.empty:
        return pd.DataFrame(columns=["resort_id", "local_date", "nbm_line", "nbm_precip", "cycle"])
    nb = nb.copy()
    nb["vs"] = pd.to_datetime(nb.valid_start, utc=True)
    nb["iss"] = pd.to_datetime(nb.issued_at, utc=True)
    w = nb.pivot_table(index=["resort_id", "iss", "vs"], columns="variable", values="value", aggfunc="last").reset_index()
    for v in ("precip", "snow_level_min", "snow_level_max"):
        if v not in w:
            w[v] = np.nan
    w["local_date"] = [(v + pd.Timedelta(hours=3)).tz_convert(meta[r]["tz"]).date() for v, r in zip(w.vs, w.resort_id)]
    want = pd.to_datetime(pd.Series([pd.Timestamp(d) for d in w.local_date])) - pd.Timedelta(days=lead_days) + pd.Timedelta(hours=12)
    w = w[(w.iss.dt.tz_localize(None).values == want.values)]
    rows = []
    for (rid, d), g in w.groupby(["resort_id", "local_date"]):
        if len(g) != 4 or g.precip.isna().any():
            continue
        line = nbm_day_line(list(zip(g.precip, g.snow_level_min, g.snow_level_max)))
        rows.append((rid, d, line, float(g.precip.sum()), g.iss.iloc[0].isoformat()))
    return pd.DataFrame(rows, columns=["resort_id", "local_date", "nbm_line", "nbm_precip", "cycle"])


# ============================================================ scoring
def classify_station_days(obs, mp, tday=None, version=TRUTH_VERSION):
    """obs station-days -> + z (station height), T and obs ('snow' | 'rain' | 'mixed' | 'unconfirmed' | None). Observations only:
    no forecast is looked at."""
    z = mp.drop_duplicates("station_id").set_index("station_id")["z"]
    obs = obs.copy()
    obs["z"] = obs.station_id.map(z)
    if tday is not None and len(tday):
        obs = obs.merge(tday, on=["station_id", "local_date"], how="left")
    if "T" not in obs:
        obs["T"] = np.nan
    S = obs["S"] if "S" in obs else pd.Series(np.nan, index=obs.index)
    obs["obs"] = [classify_eccc(p, s_, h, t_, version) if n == "eccc" else classify_pillow(p, h, t_, version)
                  for n, p, s_, h, t_ in zip(obs.network, obs.P, S, obs.dH, obs["T"])]
    return obs


def score_snow_level(obs, fc_om, fc_nbm, mp, meta, tday=None, version=TRUTH_VERSION):
    """obs: station-days (station_id, resort_id, local_date, network, P, dH, S?). → (station-day table, per-range results)."""
    obs = classify_station_days(obs, mp, tday, version)
    sd = obs[obs.obs.notna()].merge(fc_om, on=["resort_id", "local_date"], how="inner")
    sd = sd.merge(fc_nbm[["resort_id", "local_date", "nbm_line", "nbm_precip"]], on=["resort_id", "local_date"], how="left")
    sd["ours_line"] = ours_line(sd.t, sd.z_fc)
    sd["ours_snow"] = ours_snow_at(sd.t, sd.z_fc, sd.z)
    sd["nbm_snow"] = np.where(sd.nbm_line.notna(), sd.z >= sd.nbm_line, np.nan)
    sd["range"] = sd.resort_id.map({r: k for k, v in RANGES.items() for r in v})
    sd["winter"] = [f"{d.year - (d.month < 7)}-{str(d.year - (d.month < 7) + 1)[2:]}" for d in sd.local_date]
    res = {}
    for rng, g in sd.groupby("range"):
        warm = set(g.loc[g.obs.isin(["rain", "mixed"]), "local_date"])
        scored = g[g.obs.isin(["snow", "rain"])].copy()
        scored["obs_snow"] = scored.obs == "snow"
        ws = scored[scored.local_date.isin(warm)]
        r = verdict(ws)
        r["all_days"] = table(scored.ours_snow.values, scored.obs_snow.values)
        r["mixed_station_days"] = int((g.obs == "mixed").sum())
        r["unconfirmed_station_days"] = int((g.obs == "unconfirmed").sum())
        r["by_network_scored_warm"] = {f"{a}/{b}": int(n) for (a, b), n in ws.groupby(["network", "obs"]).size().items()}
        r["rain_share_all_wet_by_network"] = {k: round(float((v.obs == "rain").mean()), 3) for k, v in scored.groupby("network")}
        r["truth_version"] = version
        # robustness: each truth network on its own (not gated). ECCC manual = observed snowfall vs precipitation, the most
        # direct phase measurement we have; it needs no depth or temperature rule.
        sub = {}
        for net, gg in ws.groupby(ws.network.where(~((ws.network == "eccc") & ws.get("S", pd.Series(np.nan, index=ws.index)).notna()), "eccc-manual")):
            b2 = gg[gg.nbm_snow.notna()]
            sub[net] = {"n": int(len(gg)), "rain": int((gg.obs == "rain").sum()),
                        "ours": table(gg.ours_snow.values, gg.obs_snow.values),
                        "ours_on_nbm_days": table(b2.ours_snow.astype(bool).values, b2.obs_snow.values) if len(b2) else None,
                        "nbm": table(b2.nbm_snow.astype(bool).values, b2.obs_snow.values) if len(b2) else None}
        r["by_network_scores"] = sub
        r["stations"] = int(g.station_id.nunique())
        r["station_heights_m"] = [int(g.z.min()), int(g.z.max())] if len(g) else None
        r["by_network"] = g.groupby("network").size().to_dict()
        r["by_winter_warm"] = ws.groupby("winter").size().to_dict()
        # plan step 4.1: line agreement on wet forecast days
        dd = g.drop_duplicates(["resort_id", "local_date"])
        wet = dd[(dd.nbm_line.notna()) & ((dd.water >= 2.5) | (dd.nbm_precip >= 2.5))]
        if len(wet):
            diff = (wet.ours_line - wet.nbm_line)
            r["line_diff_m"] = {"n_resort_days": int(len(wet)), "median_abs": float(diff.abs().median()),
                                "median_signed_ours_minus_nbm": float(diff.median()), "p90_abs": float(diff.abs().quantile(0.9)),
                                "under_300m_share": float((diff.abs() < AGREE_M).mean())}
        # how far the line is off where it matters: observed rain at a station the line called snow
        fa = ws[(ws.obs == "rain") & ws.ours_snow]
        if len(fa):
            r["false_alarm_gap_m"] = {"n": int(len(fa)), "median_station_above_ours_line_m": float((fa.z - fa.ours_line).median())}
        res[rng] = r
    return sd, res


def canada_water(nbm_d, om_raw, hr, truth, mp, meta):
    """NBM / GEM / HRDPS day-1 water vs pillow SWE gain and ECCC gauge at Canadian resorts. Strict pairs only:
    station <= 25 km and within 300 m of the resort's mid height."""
    can = [r for r, m in meta.items() if m["region"] == "Canada"]
    m = mp.set_index("station_id")
    t = truth[truth.resort_id.isin(can)].copy()
    if t.empty:
        return {"note": "no Canadian station-days with a reading"}
    t["km"] = t.station_id.map(m.km)
    t["dz"] = (t.station_id.map(m.z) - pd.to_numeric(t.resort_id.map(lambda r: meta[r]["mid_m"] or np.nan))).abs()
    t = t[(t.km <= 25) & (t.dz <= 300)]
    # one observation per resort-day and network: water = pillow SWE gain (>= 0) or ECCC total_precip
    t["obs_mm"] = np.where(t.network == "eccc", t.P, t.get("dSWE", np.nan))
    t = t[t.obs_mm.notna() & (t.obs_mm > -5) & (t.obs_mm < FAULT)]
    t["obs_mm"] = t.obs_mm.clip(lower=0)
    t = t.groupby(["resort_id", "local_date", "network"])["obs_mm"].median().reset_index()
    fcs = {"NBM": nbm_d.rename(columns={"nbm_precip": "fc"})[["resort_id", "local_date", "fc"]]}
    if not om_raw.empty:
        g = om_raw[(om_raw.model == "gem_seamless") & (om_raw.variable == "precip")].copy()
        if len(g):
            g["local_date"] = [(_utc(v) + pd.Timedelta(hours=3)).tz_convert(meta[r]["tz"]).date() for v, r in zip(g.valid_start, g.resort_id)]
            gg = g.groupby(["resort_id", "local_date"])["value"].agg(["sum", "count"]).reset_index()
            fcs["GEM"] = gg[gg["count"] == 4].rename(columns={"sum": "fc"})[["resort_id", "local_date", "fc"]]
    if not hr.empty:
        h = hr.copy()
        h["iss"] = pd.to_datetime(h.issued_at, utc=True)
        h["local_date"] = [(_utc(v) + pd.Timedelta(hours=3)).tz_convert(meta[r]["tz"]).date() for v, r in zip(h.valid_start, h.resort_id)]
        # the last run issued before the local day began (lead day 1)
        h["start"] = [pd.Timestamp(d).tz_localize(meta[r]["tz"]).tz_convert("UTC") for d, r in zip(h.local_date, h.resort_id)]
        h = h[h.iss <= h.start - pd.Timedelta(hours=6)]
        h = h.sort_values("iss").groupby(["resort_id", "local_date", "valid_start"]).tail(1)
        hh = h.groupby(["resort_id", "local_date"])["value"].sum().reset_index().rename(columns={"value": "fc"})
        fcs["HRDPS"] = hh
    out = {}
    for name, f in fcs.items():
        for net in ("bc-asws", "eccc"):
            j = t[t.network == net].merge(f, on=["resort_id", "local_date"])
            if not len(j):
                continue
            o, fc = j.obs_mm.values, j.fc.values
            ev = table(fc >= 10, o >= 10)
            out[f"{name} vs {net}"] = {"days": int(len(j)), "resorts": int(j.resort_id.nunique()), "resort_ids": sorted(j.resort_id.unique()),
                                       "volume_ratio": float(fc.sum() / o.sum()) if o.sum() > 0 else float("nan"),
                                       "wet_days_obs_ge_10": int((o >= 10).sum()), "csi_10mm": ev["csi"],
                                       "dates": [str(j.local_date.min()), str(j.local_date.max())]}
    # NBM vs GEM on the SAME days, so the ratio difference is not a sample difference
    if "GEM" in fcs:
        for net in ("bc-asws", "eccc"):
            j = t[t.network == net].merge(fcs["NBM"], on=["resort_id", "local_date"]).merge(
                fcs["GEM"].rename(columns={"fc": "gem"}), on=["resort_id", "local_date"])
            if len(j) and j.obs_mm.sum() > 0:
                out[f"same days NBM / GEM vs {net}"] = {"days": int(len(j)), "nbm_ratio": float(j.fc.sum() / j.obs_mm.sum()),
                                                        "gem_ratio": float(j.gem.sum() / j.obs_mm.sum())}
    return out


# ============================================================ main
def fmt(x, nd=2):
    return "—" if x is None or (isinstance(x, float) and not np.isfinite(x)) else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def report(res, cw, meta_log, align, align_r, n_proxy, res_v1=None):
    L = ["# Snow-level check and Canada water (regional map, plan steps 4 and 5.2)", "",
         f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%M}Z. Public sources only. Gates in the script docstring "
         "(written before the run). Lead day 1. Population for the gate: station-days observed SNOW or RAIN on the range's "
         "warm-storm dates.", "", "## Inputs", ""] + [f"- {x}" for x in meta_log] + [
         f"- SNOTEL day alignment: {align} (gauge gain vs NBM day precip r: {', '.join(f'{k} {fmt(v)}' for k, v in align_r.items())})",
         f"- blend proxy resort-days written for the dry run: {n_proxy}", "", "## Verdicts", "",
         "| range | verdict | rain / snow station-days | warm dates | stations (heights m) | ours POD / FAR / HSS | NBM POD / FAR / HSS | HSS NBM−ours (90%) | line diff median abs (m) |",
         "|---|---|---|---|---|---|---|---|---|"]
    for rng in RANGES:
        r = res.get(rng)
        if not r:
            L.append(f"| {rng} | NOT ENOUGH DATA (no scored station-days) | 0 / 0 | 0 | — | — | — | — | — |")
            continue
        o, nb = r["ours"], r.get("nbm", {})
        d = r.get("hss_nbm_minus_ours")
        ld = r.get("line_diff_m", {})
        L.append(f"| {rng} | {r['verdict']} | {r['rain_station_days']} / {r['snow_station_days']} | {r['warm_dates']} | "
                 f"{r['stations']} ({r['station_heights_m']}) | {fmt(o['pod'])} / {fmt(o['far'])} / {fmt(o['hss'])} | "
                 f"{fmt(nb.get('pod'))} / {fmt(nb.get('far'))} / {fmt(nb.get('hss'))} | "
                 f"{fmt(d[0]) + ' [' + fmt(d[1]) + ', ' + fmt(d[2]) + ']' if d else '—'} | {fmt(ld.get('median_abs'), 0)} (n {ld.get('n_resort_days', 0)}) |")
    if res_v1:
        L += ["", "v1 truth (pre-registered, INVALID: depth-only rain rule, see the amendment): " + "; ".join(
            f"{k} {v['verdict']} (rain/snow {v['rain_station_days']}/{v['snow_station_days']}, ours FAR {fmt(v['ours']['far'])}, "
            f"NBM FAR {fmt(v.get('nbm', {}).get('far'))})" for k, v in res_v1.items())]
    L += ["", "### By truth network (warm dates, not gated)", "", "| range | network | n | rain | ours POD / FAR / HSS | ours on NBM days POD / FAR / HSS | NBM POD / FAR / HSS |", "|---|---|---|---|---|---|---|"]
    for rng, r in res.items():
        for net, v in (r.get("by_network_scores") or {}).items():
            o, b, nb = v["ours"], v.get("ours_on_nbm_days") or {}, v.get("nbm") or {}
            L.append(f"| {rng} | {net} | {v['n']} | {v['rain']} | {fmt(o['pod'])} / {fmt(o['far'])} / {fmt(o['hss'])} | "
                     f"{fmt(b.get('pod'))} / {fmt(b.get('far'))} / {fmt(b.get('hss'))} | {fmt(nb.get('pod'))} / {fmt(nb.get('far'))} / {fmt(nb.get('hss'))} |")
    L += ["", "## Detail", "", "```", json.dumps(res, indent=1, default=str), "```", "", "## Canada water (NBM / GEM / HRDPS day 1 vs observed, strict pairs)", "",
          "| pair | days | resorts | volume ratio | obs days >= 10 mm | CSI 10 mm |", "|---|---|---|---|---|---|"]
    for k, v in cw.items():
        if isinstance(v, str):
            L.append(f"| {k}: {v} | | | | | |")
        elif "volume_ratio" in v:
            L.append(f"| {k} | {v['days']} | {v['resorts']} ({', '.join(v['resort_ids'])}) | {fmt(v['volume_ratio'])} | {v['wet_days_obs_ge_10']} | {fmt(v['csi_10mm'])} |")
    for k, v in cw.items():
        if isinstance(v, dict) and "nbm_ratio" in v:
            L.append(f"\n{k}: {v['days']} days, NBM {fmt(v['nbm_ratio'])}, GEM {fmt(v['gem_ratio'])}")
    return "\n".join(L) + "\n"


def main(argv):
    mode = argv[1]
    con, base = connect(mode, argv[2:4] if mode == "r2" else argv[2:3])
    out = Path(argv[4] if mode == "r2" else argv[3])
    out.mkdir(parents=True, exist_ok=True)
    meta = resorts_meta()
    can = [r for r, m in meta.items() if m["region"] == "Canada" and m["latlon"] and m["latlon"][0] < 52.5]
    targets = sorted(set(sum(RANGES.values(), ())) | set(can))
    D = load(con, base, targets)
    for line in D["log"]:
        print(line)
    nbm1 = nbm_days(D["nbm"], meta, 1)
    om1 = om_days(D["om"], meta)
    print(f"NBM day-1 resort-days {len(nbm1)} (with a snow level {int(nbm1.nbm_line.notna().sum())}); "
          f"Open-Meteo day-1 resort-days {len(om1)}")
    sn = snotel_days(D["snotel"], D["map"], meta, nbm1)
    sn_df, align, align_r = (sn if isinstance(sn, tuple) else (pd.DataFrame(), "n/a", {}))
    truth = pd.concat([x for x in (sn_df, bc_days(D["bc"], D["map"], meta), eccc_days(D["eccc"], D["map"], meta)) if len(x)], ignore_index=True)
    print(f"station-days with a gauge reading: {len(truth)}")
    tday = station_tday(D["temps"], D["map"], meta)
    print(f"station-days with a temperature: {len(tday)}")
    _sd1, res_v1 = score_snow_level(truth, om1, nbm1, D["map"], meta, tday, version=1)
    sd, res = score_snow_level(truth, om1, nbm1, D["map"], meta, tday, version=2)
    cw = canada_water(nbm1, D["om"], D["hrdps"], truth, D["map"], meta)
    # the dry run's input: per resort-day lead-1 proxy of the blend (water, t; snow by the sheet's daily ratio rule)
    sys.path.insert(0, str(ROOT / "scripts" / "maps"))
    import anchor as AN
    slr = json.loads((ROOT / "public/slr.json").read_text())
    rows = []
    for r in om1.itertuples():
        line = AN.line_for(slr, r.resort_id)
        ratio = AN.ratio(r.t, line, 1)
        rows.append({"resort_id": r.resort_id, "date": str(r.local_date), "water": round(r.water, 2), "t": round(r.t, 2),
                     "snow": round(r.water * ratio / 10, 2), "lead": 1, "z_fc": r.z_fc, "models": r.models})
    pd.DataFrame(rows).to_csv(out / "blend_proxy_days.csv", index=False)
    nbm1.to_csv(out / "nbm_day1.csv", index=False)
    sd.to_csv(out / "station_days.csv", index=False)
    txt = report(res, cw, D["log"] + [f"NBM day-1 resort-days {len(nbm1)}, with a snow level {int(nbm1.nbm_line.notna().sum())}",
                                      f"Open-Meteo day-1 resort-days (>= 2 models) {len(om1)}",
                                      f"station-days with a temperature: {len(tday)}"], align, align_r, len(rows), res_v1)
    if any(p in txt.lower() for p in PAID):
        raise SystemExit("report names a paid source; refusing to write it")
    (out / "snow_level_report.md").write_text(txt)
    (out / "snow_level.json").write_text(json.dumps({"ranges": res, "canada_water": cw}, indent=1, default=str))
    print(txt)
    return res, cw


if __name__ == "__main__":
    main(sys.argv)
