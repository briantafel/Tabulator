#!/usr/bin/env python3
"""Scorer of the wind development track (scripts/wind/dev-track.json). Open development, not a test: nothing here is a
verdict, and nothing changes the locked candidate, the app or the forecast.

    python3 scripts/wind/dev_score.py <workDir> past    fit and check on past winters, one region and one winter left out
    python3 scripts/wind/dev_score.py <workDir> week    this winter's new days with the fitted numbers on record

Both run from main only, read forecasts from wind/dev/forecast/ and readings from archive/source=wind-obs/, and write only
under wind/dev/. EVERY row, forecast or reading, passes dev_guard.allowed() before it is counted, scored or printed, and
lock_check() proves on each run that the guard still refuses the locked stations. No reading is printed.
`past` is skipped when the code, dev-track.json, dev-stations.json and the list of input files are unchanged.
`week` scores a station-day once, with the numbers on record at that run, and never recalculates it.

READINGS OF THE DESIGN (forecasting confirms before the first result is used; also printed with every result):"""
from __future__ import annotations

import hashlib
import json
import math
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "issued"))
sys.path.insert(0, str(HERE.parent / "archive"))
import dev_guard as guard  # noqa: E402
import live_core as live  # noqa: E402
import on_main  # noqa: E402
import past_winter as past  # noqa: E402
import wind_core as c  # noqa: E402
import wind_dev_pull as dp  # noqa: E402

UTC = timezone.utc
LOCKED_M = 1.0348000285775523
LINE, LINE30 = 72.42048, 48.28032
PAST_WINTERS = dp.WINTERS
THIS_FROM = date(2026, 12, 24)
SKI_APART = ("nws:BRW", "nws:EMPUT", "nws:SLIDE")
OBS_MODEL = {"iem": "iem-asos", "hads": "iem-hads", "rwis": "iem-rwis", "nws": "nws"}
CANDIDATES = ("D0", "D1", "D2", "D3-3x3", "D3-5x5", "D4", "D5", "D6", "D7-day2", "D7-day3")
AGAINST_PERSISTENCE = ("D7-day2", "D7-day3")
SHARES = np.round(np.arange(0.0, 2.001, 0.05), 2)
READINGS = [
    "Station height is the listed one (USGS ground where none is listed). Exposure is the live test's measure.",
    "Regions and kinds of place are those of dev-stations.json, a proposal: the design does not define them.",
    "D3 is two candidates (3x3 and 5x5). D4 takes, at each hour, the larger of the gust and the share of the free wind at the "
    "station's height (80 m wind and the 850/700/500 mb winds, straight line in height); share 0 to 2 in steps of 0.05.",
    "D1, D2, D5 and D4 fit the log of observed over forecast on days with an observed gust, then the one shift. D6 averages "
    "the two scaled day maxima, then shifts.",
    "Airports by the past test's truth rules (gust share 10% included), all others by the live test's nws feed rule. This "
    "winter both are read from the nws feed, airports still by the past test's rules; the 70% rule is applied to the "
    "season so far, at each report.",
    "Readings are those with period_label obs, as both truth rules say: HADS hourly peaks (period 1h) are left out and counted.",
    "A forecast day is the highest of the hours 08:00 to 16:00 local; every hour the model has in that window must be there.",
    "D6 and D7 have two past winters, so dev-track's 'better in 4 of 5 winters' can never be met by them as written.",
    "D7's 'same as today' is the status on the evening the forecast is made (2 or 3 days before the lift day).",
    "NBM 5.0 (from 2026-05) has no past winter: its versions are never pooled, so D6 and D7 are not scored this winter.",
]
__doc__ += "\n" + "\n".join("  - " + r for r in READINGS)


def rules_for(zone: str) -> dict:
    return live.for_zone(live.load_rules(), zone)


def method() -> dict:
    """The block ranges of the live rules."""
    return live.load_rules()


# ---------------------------------------------------------------- readings
def open_reports(rows: list[tuple], stations: dict, models: dict[str, str]) -> tuple[dict, dict]:
    """rows: (station_id, model, variable, valid_end, period_label, value, fetched_at, run_id). -> (station -> reports,
    counts). The guard is asked about every row first; then one value per key, newest fetch."""
    seen: dict[tuple, dict] = {}
    n = {"refused by the guard": 0, "1h peak gusts left out": 0}
    for sid, model, variable, end, label, value, fetched, run in rows:
        meta = stations.get(sid)
        if meta is None or model != models[sid]:
            continue
        if not guard.allowed(sid, meta["lat"], meta["lon"], end):
            n["refused by the guard"] += 1
            continue
        if label != "obs":
            n["1h peak gusts left out"] += label == "1h" and variable == "wind_gust_max"
            continue
        if variable not in c.OBS_VARS or value is None or not math.isfinite(value):
            continue
        at = seen.setdefault((sid, variable, end), {})
        if at.setdefault((fetched, run or ""), value) != value:
            raise c.Stop(f"two readings with one fetch and run differ ({sid}, {end:%Y-%m-%d %H:%M}Z)")
    by: dict[str, dict] = {s: {} for s in stations}
    for (sid, variable, end), at in seen.items():
        by[sid].setdefault(end, {})[c.OBS_VARS[variable]] = at[max(at)]
    return {s: [(t, r.get("mean"), r.get("gust"), r.get("dir")) for t, r in sorted(v.items())] for s, v in by.items()}, n


def day_truth(sid: str, meta: dict, reports: list[tuple], winter: c.Winter) -> dict:
    """The winter's lift days of one station: status at 45 and 30 mph with PRE_DAYS before, highest gust, and whether the
    station-winter is usable (70% good lift days; airports also 10% of reports with a gust)."""
    rules = rules_for(meta["zone"])
    airport = sid.startswith("iem:")   # by the station, not the feed: this winter its reports come from the nws feed
    if not airport:
        reports = live.feed_reports(rules, reports)
    r = c.Read(rules, reports, winter)
    share = float((r.truth[c.PRE_DAYS:] >= 0).sum()) / winter.days
    ok = share >= 0.7 and (not airport or r.gust_share >= 0.1)
    return {"truth": r.truth, "truth30": r.truth30, "gust_max": r.gust_max, "usable": ok}


# ---------------------------------------------------------------- forecasts
def forecast_index(rows: list[dict], stations: dict) -> tuple[dict, int]:
    """(model, station, issued, valid) -> row, the newest fetch. The guard is asked about every row first."""
    out, refused = {}, 0
    for r in rows:
        meta = stations.get(r["station_id"])
        if meta is None:
            continue
        if not guard.allowed(r["station_id"], meta["lat"], meta["lon"], r["valid_end"]):
            refused += 1
            continue
        key = (r["model"], r["station_id"], r["issued_at"], r["valid_end"])
        old = out.get(key)
        if old is not None and old["fetched_at"] == r["fetched_at"] and old["gust_kmh"] != r["gust_kmh"]:
            raise c.Stop(f"two forecast rows with one key and fetch differ ({key[0]}, {key[1]})")
        if old is None or r["fetched_at"] > old["fetched_at"]:
            out[key] = r
    return out, refused


def lift_instants(model: str, day: date, lead: int, zone: str) -> tuple[datetime, list[datetime]]:
    run = datetime(day.year, day.month, day.day, dp.CYCLE, tzinfo=UTC) - timedelta(days=lead)
    tz, out = ZoneInfo(zone), []
    for h in dp.HOURS[model]:
        local = (run + timedelta(hours=h)).astimezone(tz)
        if local.date() == day and 8 * 3600 <= local.hour * 3600 + local.minute * 60 <= 16 * 3600:
            out.append(run + timedelta(hours=h))
    return run, out


def wind_at(row: dict, height_m: float) -> float:
    """Free wind at a height: the model's 80 m wind at its ground, then the pressure levels above it; flat beyond the ends."""
    ground, low = row["model_ground_m"], row["wind80_kmh"]
    if ground is None or low is None:
        return math.nan
    z, v = [ground + 80.0], [low]
    for p in (850, 700, 500):
        h, s = row[f"height{p}_m"], row[f"wind{p}_kmh"]
        if h is None or s is None:
            return math.nan
        if h > z[-1]:
            z.append(h)
            v.append(s)
    return float(np.interp(height_m, z, v))


def d4_table(g: np.ndarray, w: np.ndarray) -> np.ndarray:
    """The day maximum for every share of SHARES; nan when any hour lacks the gust or the free wind."""
    if not np.isfinite(g).all() or not np.isfinite(w).all():
        return np.full(len(SHARES), np.nan)
    return np.maximum(g[None, :], SHARES[:, None] * w[None, :]).max(axis=1)


def day_forecast(fc: dict, sid: str, meta: dict, day: date) -> dict:
    """What the forecasts say about one station and lift day; nan where any hour is missing."""
    height = meta["elev_m"] if meta["elev_m"] is not None else meta["ground_m"]
    out = {"f": math.nan, "f3": math.nan, "f5": math.nan, "d4": None, "dz": math.nan,
           "nbm": {1: math.nan, 2: math.nan, 3: math.nan}}
    run, ts = lift_instants("hrrr", day, 1, meta["zone"])
    got = [fc.get(("hrrr", sid, run, t)) for t in ts]
    if ts and all(r is not None for r in got):
        def top(key):
            vals = [r[key] for r in got]
            return math.nan if any(x is None for x in vals) else max(vals)

        out["f"], out["f3"], out["f5"] = top("gust_kmh"), top("gust_3x3_max_kmh"), top("gust_5x5_max_kmh")
        out["d4"] = d4_table(np.array([math.nan if r["gust_kmh"] is None else r["gust_kmh"] for r in got]),
                             np.array([wind_at(r, height) for r in got]))
        if got[0]["model_ground_m"] is not None:
            out["dz"] = (height - got[0]["model_ground_m"]) / 1000.0
    for lead in (1, 2, 3):
        run, ts = lift_instants("nbm", day, lead, meta["zone"])
        vals = [(fc.get(("nbm", sid, run, t)) or {}).get("gust_kmh") for t in ts]
        if ts and all(v is not None for v in vals):
            out["nbm"][lead] = max(vals)
    return out


def rows_of_winter(sid: str, meta: dict, truth: dict, fc: dict, winter: c.Winter, w: int) -> list[dict]:
    """One row per lift day with a known status and a known 'same as today'."""
    out = []
    for d in range(winter.days):
        day = winter.date(d)
        o, p = int(truth["truth"][c.PRE_DAYS + d]), int(truth["truth"][c.PRE_DAYS + d - 1])
        if o == c.MISSING or p == c.MISSING:
            continue
        o30, p30 = int(truth["truth30"][c.PRE_DAYS + d]), int(truth["truth30"][c.PRE_DAYS + d - 1])
        g = float(truth["gust_max"][d])
        earlier = {}
        for lead in (2, 3):   # the status known when a day-2 or day-3 forecast is made
            x = int(truth["truth"][c.PRE_DAYS + d - lead])
            earlier[f"p{lead}"] = None if x == c.MISSING else x == c.EVENT
        out.append({"station": sid, "region": meta["region"], "kind": meta["kind"], "winter": winter.name, "w": w, "d": d,
                    "date": day.isoformat(), "o": o == c.EVENT, "p": p == c.EVENT,
                    "o30": None if o30 == c.MISSING else o30 == c.EVENT,
                    "p30": None if p30 == c.MISSING else p30 == c.EVENT,
                    "obs_gust": g, "exposure": meta["lower_share"], **earlier, **day_forecast(fc, sid, meta, day)})
    return out


# ---------------------------------------------------------------- candidates
def cut(vals: np.ndarray, o: np.ndarray) -> float:
    """The one shift: the multiplier that makes calls match events at 45 mph (wind_core's fit rule)."""
    return c.cut_multiplier(method_cached(), vals, o)


_method: dict = {}


def method_cached() -> dict:
    if not _method:
        _method.update(method())
    return _method


def d4_value(row: dict, share: float) -> float:
    return math.nan if row["d4"] is None else float(row["d4"][int(np.argmin(np.abs(SHARES - share)))])


def base(cand: str, row: dict, p: dict) -> float:
    """The candidate's value before the shift; nan when an input is missing."""
    if cand in ("D0", "D1", "D2", "D5"):
        f = row["f"]
        if cand in ("D1", "D2"):
            f = f * math.exp(p["b"] * row["dz"] + (p.get("c", 0.0) * row["exposure"]))
        if cand == "D5":
            f = f * math.exp(p["kinds"].get(row["kind"], p["all"]))
        return f
    if cand.startswith("D3"):
        return row["f3" if cand == "D3-3x3" else "f5"]
    if cand == "D4":
        return d4_value(row, p["share"])
    if cand == "D6":
        return (row["f"] * p["m_hrrr"] + row["nbm"][1] * p["m_nbm"]) / 2
    return row["nbm"][int(cand[-1])]


def fit_one(cand: str, train: list[dict]) -> dict:
    """The numbers of one candidate from past rows. Raises c.Stop when the rows cannot give them."""
    if cand == "D0":
        return {"m": LOCKED_M}
    p: dict = {}
    logs = [r for r in train if np.isfinite(r["obs_gust"]) and r["obs_gust"] > 0 and r["f"] > 0]
    if cand in ("D1", "D2"):
        use = [r for r in logs if np.isfinite(r["dz"]) and (cand == "D1" or r["exposure"] is not None)]
        cols = [[1.0, r["dz"]] + ([r["exposure"]] if cand == "D2" else []) for r in use]
        if len(use) <= len(cols[0] if cols else []) or len({r["station"] for r in use}) < 3:
            raise c.Stop(f"{cand}: too few rows or stations to fit")
        coef = np.linalg.lstsq(np.array(cols), np.log([r["obs_gust"] / r["f"] for r in use]), rcond=None)[0]
        p = {"b": float(coef[1]), "c": float(coef[2]) if cand == "D2" else 0.0}
    elif cand == "D4":
        use = [r for r in logs if np.isfinite(d4_value(r, 0.0))]
        if not use:
            raise c.Stop("D4: no rows with a free wind")
        y = np.log([r["obs_gust"] for r in use])
        err = [(float(np.var(y - np.log([d4_value(r, s) for r in use]))), float(s)) for s in SHARES]
        p = {"share": min(err)[1]}
    elif cand == "D5":
        if not logs:
            raise c.Stop("D5: no rows to fit")
        by: dict[str, list] = {}
        for r in logs:
            by.setdefault(r["kind"], []).append(math.log(r["obs_gust"] / r["f"]))
        p = {"kinds": {k: float(np.mean(v)) for k, v in by.items()},
             "all": float(np.mean([x for v in by.values() for x in v]))}
    elif cand == "D6":
        use = [r for r in train if np.isfinite(r["f"]) and np.isfinite(r["nbm"][1])]
        if not use:
            raise c.Stop("D6: no rows with both models")
        o = np.array([r["o"] for r in use])
        p = {"m_hrrr": cut(np.array([r["f"] for r in use]), o), "m_nbm": cut(np.array([r["nbm"][1] for r in use]), o)}
    vals = np.array([base(cand, r, p) for r in train])
    has = np.isfinite(vals)
    if not has.any():
        raise c.Stop(f"{cand}: no training row has its inputs")
    p["m"] = cut(vals[has], np.array([r["o"] for r in train])[has])
    return p


def value(cand: str, row: dict, p: dict) -> float:
    return base(cand, row, p) * p["m"]


def left_out(cand: str, rows: list[dict]) -> tuple[np.ndarray, list[str]]:
    """Every row's value from numbers fitted without its region and without its winter."""
    out, notes, cache = np.full(len(rows), np.nan), [], {}
    for i, r in enumerate(rows):
        key = (r["region"], r["winter"])
        if key not in cache:
            train = [t for t in rows if t["region"] != key[0] and t["winter"] != key[1]]
            try:
                cache[key] = fit_one(cand, train)
            except c.Stop as e:
                cache[key] = None
                notes.append(f"{cand}: no fit for {key[0]} {key[1]} left out ({e})")
        if cache[key] is not None:
            out[i] = value(cand, r, cache[key])
    return out, notes


# ---------------------------------------------------------------- measures
def arrays(rows: list[dict]) -> dict:
    ids = {s: i for i, s in enumerate(sorted({r["station"] for r in rows}))}
    return {"s": np.array([ids[r["station"]] for r in rows]), "w": np.array([r["w"] for r in rows]),
            "d": np.array([r["d"] for r in rows]), "l": np.ones(len(rows), int),
            "o": np.array([r["o"] for r in rows], bool), "p": np.array([r["p"] for r in rows], bool)}


def scores(f: np.ndarray, o: np.ndarray) -> dict:
    h, miss, fa = int((f & o).sum()), int((~f & o).sum()), int((f & ~o).sum())
    div = lambda a, b: round(a / b, 3) if b else None
    return {"CSI": div(h, h + miss + fa), "POD": div(h, h + miss), "FAR": div(fa, h + fa), "calls_over_events": div(h + fa, h + miss)}


def measure(cand: str, rows: list[dict], vals: np.ndarray, d0: np.ndarray, rules: dict, ranges: bool = True) -> dict:
    """One candidate on the rows where it and D0 both have a value: paired."""
    same = "p" + cand[-1] if cand in AGAINST_PERSISTENCE else "p"
    has = np.isfinite(vals) & np.isfinite(d0) & np.array([r.get(same) is not None for r in rows], bool)
    sub = [r for r, k in zip(rows, has) if k]
    out: dict = {"candidate": cand, "station_days": len(sub), "windy_days": int(sum(r["o"] for r in sub))}
    if not sub:
        return out
    a, f, z = arrays(sub), vals[has] > LINE, d0[has] > LINE
    a["p"] = np.array([r[same] for r in sub], bool)
    ref, ref_name = (a["p"], "same_as_today") if cand in AGAINST_PERSISTENCE else (z, "D0")
    out["45mph"] = {"candidate": scores(f, a["o"]), "D0": scores(z, a["o"]), "same_as_today": scores(a["p"], a["o"])}
    k30 = np.array([r["o30"] is not None for r in sub])
    o30 = np.array([bool(r["o30"]) for r in sub])
    out["30mph"] = {"candidate": scores(vals[has][k30] > LINE30, o30[k30]), "D0": scores(d0[has][k30] > LINE30, o30[k30])}
    if ranges:
        for name, other in (("gain_on_D0", z), ("gain_on_same_as_today", a["p"])):
            d = c.difference(rules, f, other, a)
            out[name] = {k: (None if d[k] is None else round(float(d[k]), 3)) for k in ("diff", "low", "high")}
    for key, name in (("winter", "by_winter"), ("region", "by_region")):
        parts = {}
        for v in sorted({r[key] for r in sub}):
            m = np.array([r[key] == v for r in sub])
            mine, base0 = scores(f[m], a["o"][m])["CSI"], scores(ref[m], a["o"][m])["CSI"]
            parts[v] = {"windy_days": int(a["o"][m].sum()), "CSI": mine, f"{ref_name}_CSI": base0,
                        "gain": None if mine is None or base0 is None else round(mine - base0, 3)}
        out[name] = parts
    out["log_observed_over_forecast"] = spread(sub, vals[has])
    return out


def spread(rows: list[dict], vals: np.ndarray) -> dict:
    """Middle and spread (quartile range) of log(observed gust / forecast), by region, kind and height gap."""
    logs = np.array([math.log(r["obs_gust"] / v) if np.isfinite(r["obs_gust"]) and r["obs_gust"] > 0 and v > 0 else math.nan
                     for r, v in zip(rows, vals)])
    gap = lambda r: ("unknown" if not np.isfinite(r["dz"]) else "model ground over 100 m low" if r["dz"] > 0.1
                     else "model ground over 100 m high" if r["dz"] < -0.1 else "within 100 m")
    out = {}
    for name, key in (("region", lambda r: r["region"]), ("kind", lambda r: r["kind"]), ("height_gap", gap)):
        out[name] = {}
        for v in sorted({key(r) for r in rows}):
            x = logs[np.array([key(r) == v for r in rows])]
            x = x[np.isfinite(x)]
            if len(x):
                q = np.percentile(x, [25, 50, 75])
                out[name][v] = {"days": len(x), "middle": round(float(q[1]), 3), "spread": round(float(q[2] - q[0]), 3)}
    return out


def step_up(m: dict) -> dict:
    """The past-winter half of dev-track step_up (this winter's 'not clearly worse' is read from the weekly table)."""
    gain = m.get("gain_on_same_as_today" if m["candidate"] in AGAINST_PERSISTENCE else "gain_on_D0") or {}
    winters = m.get("by_winter", {}).values()
    regions = [r for r in m.get("by_region", {}).values() if r["windy_days"] >= 20]
    t30, t45 = m.get("30mph", {}), m.get("45mph", {}).get("candidate", {})
    a, b = (t30.get("candidate") or {}).get("CSI"), (t30.get("D0") or {}).get("CSI")
    ratio = t45.get("calls_over_events")
    checks = {"range above 0": gain.get("low") is not None and gain["low"] > 0,
              "better in 4 of 5 winters": sum((w["gain"] or 0) > 0 for w in winters) >= 4,
              "better in over half of the regions with 20 windy days": bool(regions) and sum((r["gain"] or 0) > 0 for r in regions) > len(regions) / 2,
              "not worse at 30 mph": a is not None and b is not None and a >= b,
              "calls 0.67 to 1.5 times events": ratio is not None and 0.67 <= ratio <= 1.5}
    return {**checks, "all": all(checks.values())}


def score_past(rows: list[dict], say) -> tuple[dict, dict]:
    """-> (result, fitted numbers on all past rows)."""
    rules = method_cached()
    d0, _ = left_out("D0", rows)
    results, fits, notes = [], {}, []
    for cand in CANDIDATES:
        vals, why = left_out(cand, rows) if cand != "D0" else (d0, [])
        notes += why
        m = measure(cand, rows, vals, d0, rules)
        if cand != "D0" and "45mph" in m:
            m["step_up"] = step_up(m)
        results.append(m)
        try:
            fits[cand] = fit_one(cand, rows)
        except c.Stop as e:
            notes.append(f"{cand}: no numbers fitted on all past rows ({e})")
    for line in notes:
        say(line)
    return {"candidates_tried": len(CANDIDATES) - 1, "results": results, "notes": notes, "readings": READINGS}, fits


def table_lines(result: dict) -> list[str]:
    out = [f"Candidates tried beside D0: {result['candidates_tried']}. Past winters, every number from rows left out of its fit.",
           "| candidate | station-days | windy | CSI | D0 CSI | same as today | gain on D0 (90%) | POD | FAR | calls/events | CSI 30 |",
           "|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|"]
    for m in result["results"]:
        if "45mph" not in m:
            out.append(f"| {m['candidate']} | {m['station_days']} | no rows |")
            continue
        t, g = m["45mph"], m.get("gain_on_D0", {})
        a = t["candidate"]
        out.append(f"| {m['candidate']} | {m['station_days']} | {m['windy_days']} | {a['CSI']} | {t['D0']['CSI']} | "
                   f"{t['same_as_today']['CSI']} | {g.get('diff')} [{g.get('low')}, {g.get('high')}] | {a['POD']} | {a['FAR']} | "
                   f"{a['calls_over_events']} | {m['30mph']['candidate']['CSI']} |")
    return out + [""] + ["- " + r for r in result["readings"]]


# ---------------------------------------------------------------- reading the bucket
def months_between(first: date, last: date) -> list[str]:
    return past.months(first, last)


def read_obs(store, work: Path, winters: list[c.Winter], models: dict[str, str], hashes: dict) -> list[tuple]:
    """Reading rows of the asked stations only, month by month (31 days before each winter to the day after it)."""
    ms = sorted({m for w in winters for m in months_between(w.first - timedelta(days=c.STRETCH_DAYS), w.last + timedelta(days=1))})
    rows = []
    for m in ms:
        keys = [k for k in store.list(f"archive/source=wind-obs/month={m}/") if k.endswith(".parquet")]
        if not keys:
            continue
        hashes.update({k: 1 for k in keys})
        files = past.fetch(store, keys, work)
        got = past.query([str(f) for f in files.values()],
                         "station_id, model, variable, epoch(valid_end), period_label, value, epoch(fetched_at), run_id",
                         "source = 'wind-obs' AND kind = 'observation' AND list_contains(?, station_id) AND list_contains(?, variable)",
                         [sorted(models), sorted(c.OBS_VARS)])
        rows += [(r[0], r[1], r[2], datetime.fromtimestamp(r[3], UTC), r[4], r[5], r[6], r[7]) for r in got]
        for f in files.values():
            f.unlink()
    return rows


FC_COLUMNS = ["station_id", "model", "issued_at", "valid_end", "fetched_at", "gust_kmh", "gust_3x3_max_kmh",
              "gust_5x5_max_kmh", "model_ground_m", "wind80_kmh", "wind850_kmh", "wind700_kmh", "wind500_kmh",
              "height850_m", "height700_m", "height500_m"]
FC_TIMES = ("issued_at", "valid_end", "fetched_at")


def read_forecasts(store, work: Path, ids: list[str], hashes: dict, months: list[str] | None = None) -> list[dict]:
    rows = []
    for model in ("hrrr", "nbm"):
        keys = [k for k in store.list(f"{dp.PREFIX}forecast/model={model}/") if k.endswith(".parquet")
                and (months is None or k.split("/")[-2].split("=")[1] in months)]
        if not keys:
            continue
        hashes.update({k: 1 for k in keys})
        files = past.fetch(store, keys, work)
        cols = ", ".join(f"epoch({k})" if k in FC_TIMES else k for k in FC_COLUMNS)
        for r in past.query([str(f) for f in files.values()], cols, "list_contains(?, station_id)", [ids]):
            x = dict(zip(FC_COLUMNS, r))
            for k in FC_TIMES:
                x[k] = datetime.fromtimestamp(x[k], UTC)
            rows.append(x)
    return rows


def code_hash(inputs: dict) -> str:
    files = [Path(__file__), HERE / "dev_guard.py", HERE / "wind_core.py", HERE / "live_core.py", HERE / "live-prereg.json",
             HERE / "dev-track.json", HERE / "dev-stations.json", HERE.parent / "issued" / "score.py"]
    h = hashlib.sha256()
    for f in files:
        h.update(f.name.encode() + f.read_bytes())
    h.update(json.dumps(sorted(inputs)).encode())
    return h.hexdigest()


def fc_months(winters: list[c.Winter]) -> list[str]:
    """The months of the runs that serve these winters (a run is up to 3 days before its lift day)."""
    return sorted({m for w in winters for m in months_between(w.first - timedelta(days=3), w.last)})


def fc_runs(model: str, winter: c.Winter) -> list[datetime]:
    """The runs that serve a winter: from the longest lead before its first day to a day before its last."""
    d = winter.first - timedelta(days=3 if model == "nbm" else 1)
    return [datetime(x.year, x.month, x.day, dp.CYCLE, tzinfo=UTC)
            for x in (d + timedelta(days=i) for i in range((winter.last - timedelta(days=1) - d).days + 1))]


def pull_coverage(store, work: Path, ids: list[str], winters: list[c.Winter], say) -> None:
    """Says per model and winter how many runs are held, and refuses when any was never pulled. A run the source has no
    file for is on record (wind/dev/gap/) and is not 'never pulled'."""
    short = []
    for model in ("hrrr", "nbm"):
        have, gaps = dp.held(store, work, model), dp.known_gaps(store, work, model)
        for w in winters:
            if model == "nbm" and w.name not in dp.NBM_WINTERS:
                continue
            asked = fc_runs(model, w)
            lacking = [r for r in asked if dp.missing_stations(have.get(r, {}), model, ids)]
            gone = [r for r in lacking if r in gaps]
            never = [r for r in lacking if r not in gaps]
            say(f"forecast coverage {model} {w.name}: {len(asked) - len(lacking)} of {len(asked)} runs held, "
                f"{len(gone)} with no file at the source, {len(never)} not pulled")
            if never:
                short.append(f"{model} {w.name} ({len(never)} runs, first {never[0]:%Y-%m-%d})")
    if short:
        raise c.Refused(f"the pull is not complete: {'; '.join(short)}. Nothing was scored: dispatch the pull again")


def input_keys(store, winters: list[c.Winter]) -> list[str]:
    ms = {m for w in winters for m in months_between(w.first - timedelta(days=c.STRETCH_DAYS), w.last + timedelta(days=1))}
    obs = [k for m in sorted(ms) for k in store.list(f"archive/source=wind-obs/month={m}/") if k.endswith(".parquet")]
    runs = set(fc_months(winters))
    return obs + [k for k in store.list(f"{dp.PREFIX}forecast/") if k.endswith(".parquet") and k.split("/")[-2].split("=")[1] in runs]


def put_json(store, key: str, body) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / "body.json"
        f.write_text(json.dumps(body, default=float))
        store.put_new(key, f)


def get_json(store, key: str, work: Path):
    return json.loads(store.get(key, work / "json" / key.replace("/", "_")).read_text())


def past_winters() -> list[c.Winter]:
    return [c.Winter(n, date(int(n[:4]), 11, 1), (date(int(n[:4]) + 1, 4, 30) - date(int(n[:4]), 11, 1)).days + 1, "fit")
            for n in PAST_WINTERS]


def run_past(store, work: Path, say, stations: dict, stamp: str, ignore_record: bool = False) -> dict | None:
    pool = {s: m for s, m in stations.items() if m["pool"] == "past"}
    models = {s: OBS_MODEL[s.split(":")[0]] for s in pool}
    winters = past_winters()
    tag = code_hash({k: 1 for k in input_keys(store, winters)})
    if not ignore_record and any(k.endswith(f"-{tag[:16]}/result.json") for k in store.list(f"{dp.PREFIX}score/")):
        say(f"past winters: already scored with this code, these files and these rules ({tag[:16]}); skipped")
        return None
    pull_coverage(store, work, sorted(pool), winters, say)
    hashes: dict = {}
    fc, refused_fc = forecast_index(read_forecasts(store, work, sorted(pool), hashes, fc_months(winters)), pool)
    if not fc:
        raise c.Refused("no forecasts are held under wind/dev/forecast/: run the pull first")
    reports, n = open_reports(read_obs(store, work, winters, models, hashes), pool, models)
    lacking = sorted(s for s in pool if not reports[s])
    if lacking:
        say(f"MISSING: no readings at all for {', '.join(lacking)}")
    rows, dropped = [], []
    for sid, meta in sorted(pool.items()):
        for w, winter in enumerate(winters):
            truth = day_truth(sid, meta, reports[sid], winter)
            if truth["usable"]:
                rows += rows_of_winter(sid, meta, truth, fc, winter, w)
            else:
                dropped.append(f"{sid} {winter.name}")
    say(f"past winters: {len(rows)} station-days at {len({r['station'] for r in rows})} stations; {len(dropped)} station-winters "
        f"under the 70% or gust rule; guard refused {refused_fc} forecast rows and {n['refused by the guard']} readings; "
        f"{n['1h peak gusts left out']} hourly peak gusts left out")
    if not rows:
        raise c.Refused("no station-day is usable")
    for w in winters:
        mine = [r for r in rows if r["winter"] == w.name]
        nbm = f", {sum(math.isfinite(r['nbm'][1]) for r in mine)} with NBM day 1" if w.name in dp.NBM_WINTERS else ""
        say(f"forecast coverage {w.name}: {sum(math.isfinite(r['f']) for r in mine)} of {len(mine)} station-days with HRRR{nbm}")
    result, fits = score_past(rows, say)
    out = f"{dp.PREFIX}score/past-{stamp}-{tag[:16]}/"
    put_json(store, out + "fit.json", {"hash": tag, "at": stamp, "fits": fits})
    put_json(store, out + "result.json", {"hash": tag, "at": stamp, "stations_left_out": dropped, "readings_counts": n, **result})
    for line in table_lines(result):
        say(line)
    return result


# ---------------------------------------------------------------- the weekly score of this winter
def latest_fit(store, work: Path) -> tuple[str, dict]:
    keys = sorted(k for k in store.list(f"{dp.PREFIX}score/past-") if k.endswith("/fit.json"))
    if not keys:
        raise c.Refused("no fitted numbers on record: the past-winter score comes first")
    return keys[-1], get_json(store, keys[-1], work)["fits"]


def week_line(m: dict) -> str:
    g = m.get("gain_on_D0") or {}
    if g.get("low") is not None and g["low"] > 0:
        return "better"
    if g.get("high") is not None and g["high"] < 0:
        return "worse"
    return "no difference shown"


def report_rows(title: str, rows: list[dict], say, verdict: bool) -> None:
    """One block of the weekly report. verdict: the season's better / worse / no difference shown beside D0."""
    say(f"{title}: {len(rows)} station-days, {sum(r['o'] for r in rows)} windy")
    if not rows:
        return
    get = lambda name: np.array([math.nan if r["values"].get(name) is None else r["values"][name] for r in rows])
    d0 = get("D0")
    for cand in CANDIDATES:
        if cand.startswith(("D6", "D7")):
            continue
        m = measure(cand, rows, get(cand), d0, method_cached(), ranges=verdict)
        if "45mph" in m:
            t = m["45mph"]
            say(f"  {cand}: CSI {t['candidate']['CSI']} on {m['station_days']} days (D0 {t['D0']['CSI']}, same as today "
                f"{t['same_as_today']['CSI']})" + (f": {week_line(m)}" if verdict and cand != "D0" else ""))


def run_week(store, work: Path, say, stations: dict, now: datetime, stamp: str) -> None:
    """A station-day is put on record only with its HRRR value; one without waits for a later run. Everything that can
    refuse the run is checked before anything is written."""
    pool = dp.open_stations(stations, now)
    ids = {s: "nws:" + s.split(":")[1] for s in pool}
    last = now.date() - timedelta(days=2)   # its readings are in
    old = [r for k in sorted(store.list(f"{dp.PREFIX}week/")) if k.endswith("/rows.json") for r in get_json(store, k, work)]
    done = {(r["station"], r["date"]) for r in old}
    if last < THIS_FROM:
        say("this winter: no day to score yet")
        return
    winter = c.Winter("2026-27", THIS_FROM, (last - THIS_FROM).days + 1, "fit")
    fit_key, fits = latest_fit(store, work)
    by_obs = {ids[s]: m for s, m in pool.items()}
    hashes: dict = {}
    raw = read_obs(store, work, [winter], {o: "nws" for o in by_obs}, hashes)
    reports, n = open_reports(raw, by_obs, {o: "nws" for o in by_obs})
    fc, refused = forecast_index(read_forecasts(store, work, sorted(pool), hashes,
                                                months_between(THIS_FROM - timedelta(days=3), last)), pool)
    reported = sorted(s for s in pool if any(t.date() >= now.date() - timedelta(days=8) for t, *_ in reports[ids[s]]))
    missing = sorted(s for s in pool if not any(k[0] == "hrrr" and k[1] == s for k in fc))
    if missing:
        raise c.Refused(f"no HRRR forecast is held this winter for {len(missing)} open stations (first {missing[0]}): "
                        "pull the week first. Nothing was written")
    if len(reported) < len(pool) / 2:
        raise c.Refused(f"under half the open stations reported ({len(reported)} of {len(pool)}). Nothing was written")
    new, usable, waiting = [], set(), 0
    for sid, meta in sorted(pool.items()):
        truth = day_truth(sid, meta, reports[ids[sid]], winter)
        if truth["usable"]:   # the 70% rule (and, at airports, the gust share) on the season so far
            usable.add(sid)
        for r in rows_of_winter(sid, meta, truth, fc, winter, 0):
            if (sid, r["date"]) in done:
                continue
            if not math.isfinite(r["f"]):
                waiting += 1
                continue
            calls = {cand: value(cand, r, fits[cand]) for cand in CANDIDATES if cand in fits and not cand.startswith(("D6", "D7"))}
            keep = {k: r[k] for k in ("station", "region", "kind", "winter", "w", "d", "date", "o", "p", "o30", "p30", "obs_gust", "dz")}
            keep["values"] = {k: (v if math.isfinite(v) else None) for k, v in calls.items()}
            new.append(keep)
    say(f"this winter: {len(reported)} of {len(pool)} open stations reported in the last 8 days; guard refused {refused} forecast "
        f"rows and {n['refused by the guard']} readings; {len(new)} new station-days; fitted numbers {fit_key}")
    if waiting:
        say(f"this winter: {waiting} station-days have readings but not their full HRRR day; not recorded, tried again next run")
    everything = old + new
    if new:
        put_json(store, f"{dp.PREFIX}week/{stamp}/rows.json", new)
    else:
        say("this winter: no new day this week")
    out = sorted(set(pool) - usable)
    if out:
        say(f"not counted so far (under 70% good lift days, or an airport's gust share): {', '.join(out)}")
    for heading, rows, verdict in (("new days", new, False), ("season so far", everything, True)):
        rows = [r for r in rows if r["station"] in usable]
        report_rows(f"{heading}, open stations", [r for r in rows if r["station"] not in SKI_APART], say, verdict)
        report_rows(f"{heading}, BRW, EMPUT, SLIDE (position check failed; apart)",
                    [r for r in rows if r["station"] in SKI_APART], say, verdict)
    say("D6, D7: not scored this winter (NBM 5.0 has no past winter to fit on)")


def main(a: list[str]) -> int:
    if len(a) != 2 or a[1] not in ("past", "week"):
        raise SystemExit("usage: dev_score.py <workDir> past|week")
    work = Path(a[0])
    work.mkdir(parents=True, exist_ok=True)
    lines = []

    def say(line):
        lines.append(line)
        print(line, flush=True)

    now = datetime.now(UTC)
    say(f"lock check: the guard refuses all {dp.lock_check(now)} locked stations")
    if why := on_main.problem():
        raise SystemExit(f"REFUSED: {why}")
    if not os.environ.get("R2_BUCKET"):
        raise SystemExit("REFUSED: no bucket (R2_BUCKET)")
    store = dp.DevStore(f"s3://{os.environ['R2_BUCKET']}")
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    try:
        if a[1] == "past":
            run_past(store, work, say, dp.stations(), stamp)
        else:
            run_week(store, work, say, dp.stations(), now, stamp)
    finally:
        dp.report(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
