"""Score ewg-1 (claude/prereg-elevation-water-2026-12-28.md): does NBM's water-by-height line beat "same water at every height"?

    score_pairs.py DATA [--lists lists.json]                 counts only (the default: no gain, no ratio, no skill is printed)
    score_pairs.py DATA --score --out result.json            the one scoring run; refuses if result.json exists or a minimum fails
    ... --forward                                            set F (2026-27, Utah included), refused before its look date

DATA is a folder of CSVs (empty cell = missing; a missing reading or NBM day DROPS the case and is counted, never scored as 0 or g = 1):
  readings.csv  station, date, prec_gain_mm, swe_gain_mm, tmax_c           raw daily gains; the QC of the rules is applied here
  lines.csv     pair, date, lead, nbm_version, water_mid_mm, ok, a, b, lo_m, hi_m, mid_m
                one row per pair, local day and lead (core.fit_line at the pair's midpoint). NBM block missing = no row. ok = 0: no fit, g = 1
  guard.csv     station, kind (snotel | board), date, lead, paid, water_mm (blend at mid), g, rho_live, rho_fix, obs_mm,
                obs_snow_in, live_snow_in, fix_snow_in, type (cold | warm)
  climo.csv     pair, ratio                                                 reference only, optional

Independent unit: the week. Range-storms are averaged first, then whole weeks are resampled across all ranges."""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import math
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path

import numpy as np

import core

HERE = Path(__file__).resolve().parent
RULES = core.RULES
C_MM = RULES["arithmetic"]["soften_mm"]


def _issued():
    sys.path.insert(0, str(HERE.parent / "issued"))
    spec = importlib.util.spec_from_file_location("issued_score", HERE.parent / "issued" / "score.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


interval = _issued().interval            # the settled range rule (7-day blocks widened for few blocks), one copy


class Refused(SystemExit):
    pass


# ------------------------------------------------------------------ input
def num(x, where):
    x = (x or "").strip()
    if not x:
        return None
    v = float(x)
    if not math.isfinite(v):
        raise Refused(f"{where}: {x!r} is not a number")
    return v


def table(path, key):
    rows = list(csv.DictReader(open(path, newline="")))
    seen = set()
    for r in rows:
        k = tuple(r[c] for c in key)
        if k in seen:
            raise Refused(f"{Path(path).name}: {k} twice; each case counts once")
        seen.add(k)
    return rows


def qc_gain(gain, other, q=RULES["qc"]):
    """A day's gain after the rules: None = dropped. -5 to 0 counts as 0."""
    if gain is None or gain < q["drop_below_mm"]:
        return None
    if gain > q["drop_above_mm"] and not (other is not None and min(gain, other) > q["keep_above_if_both_over_mm"]):
        return None
    return max(0.0, gain)


def load(folder, lists, forward=False):
    f = Path(folder)
    obs = {}
    for r in table(f / "readings.csv", ("station", "date")):
        p, s = num(r["prec_gain_mm"], "readings"), num(r["swe_gain_mm"], "readings")
        obs[r["station"], date.fromisoformat(r["date"])] = {"prec": qc_gain(p, s), "swe": qc_gain(s, p), "tmax": num(r["tmax_c"], "readings")}
    win = {k: (date.fromisoformat(w["from"]), date.fromisoformat(w["to"]), w["nbm"]) for k, w in RULES["winters"].items()}
    lines = {}
    for r in table(f / "lines.csv", ("pair", "date", "lead")):
        d = date.fromisoformat(r["date"])
        ver = next((v for a, b, v in win.values() if a <= d <= b), None)
        if ver != r["nbm_version"]:
            raise Refused(f"lines: {r['date']} carries NBM {r['nbm_version']}, the rules say {ver}; versions are never mixed")
        v = {k: num(r[k], "lines") for k in ("water_mid_mm", "a", "b", "lo_m", "hi_m", "mid_m")}
        if v["water_mid_mm"] is None:
            continue                                           # missing: no row, so the pair-storm drops
        ok = r["ok"].strip() == "1"
        if ok and None in v.values():
            raise Refused(f"lines: {r['pair']} {d} is marked fitted but has an empty number")
        ln = core.Line(True, "", v["a"], v["b"], v["lo_m"], v["hi_m"], v["mid_m"]) if ok else core.Line(False, "no fit")
        lines[r["pair"], d, int(r["lead"])] = (v["water_mid_mm"], ln)
    climo = {r["pair"]: num(r["ratio"], "climo") for r in table(f / "climo.csv", ("pair",))} if (f / "climo.csv").exists() else {}
    guard = []
    if (f / "guard.csv").exists():
        for i, r in enumerate(table(f / "guard.csv", ("station", "date", "lead"))):
            if r["paid"].strip() != "0":
                raise Refused(f"guard row {i}: a paid source; no paid value may enter this test")
            guard.append({**r, "date": date.fromisoformat(r["date"]), "lead": int(r["lead"]),
                          **{k: num(r.get(k), "guard") for k in ("water_mm", "g", "rho_live", "rho_fix", "obs_mm", "obs_snow_in", "live_snow_in", "fix_snow_in")}})
    pairs = [p for p in lists["pairs"] if forward or not p["forward_only"]]
    return {"obs": obs, "lines": lines, "climo": climo, "guard": guard, "pairs": pairs, "elev": {s["id"]: s["elev_m"] for s in lists["stations"]},
            "km": {p["id"]: p.get("km") for p in lists["pairs"]},
            "tier": {g["id"]: g["tier"] for g in lists["guard"] if forward or not g["forward_only"]}, "boards": {b["id"] for b in lists["boards"]}}


# ------------------------------------------------------------------ storms and pair-storms
def storms(D, rng, winter):
    """[[days]] of one range: at least half of the reporting stations gain 2.5 mm; a one-day gap merges; cut at 5 days."""
    S, w = RULES["storm"], RULES["winters"][winter]
    st = sorted({x for p in D["pairs"] if p["range"] == rng for x in (p["low"], p["high"])})
    d, end, wet = date.fromisoformat(w["from"]), date.fromisoformat(w["to"]), []
    while d <= end:
        v = [o["prec"] for x in st if (o := D["obs"].get((x, d))) and o["prec"] is not None]
        if len(v) >= S["min_reporting_stations"] and sum(g >= S["station_gain_mm"] for g in v) >= S["min_station_share"] * len(v):
            wet.append(d)
        d += timedelta(days=1)
    runs = []
    for d in wet:
        if runs and (d - runs[-1][-1]).days <= S["merge_gap_days"] + 1:
            runs[-1] += [runs[-1][-1] + timedelta(days=k) for k in range(1, (d - runs[-1][-1]).days + 1)]
        else:
            runs.append([d])
    return [r[i:i + S["max_days"]] for r in runs for i in range(0, len(r), S["max_days"])]


def pair_storms(D, winter, leads, truth="prec", cold=False):
    """Usable pair-storms with ln R, ln FIX per lead, and how many were possible before any was dropped."""
    S, out, possible, usable = RULES["storm"], [], 0, 0
    for rng in sorted({p["range"] for p in D["pairs"]}):
        for days in storms(D, rng, winter):
            for p in (q for q in D["pairs"] if q["range"] == rng):
                possible += 1
                o = [(D["obs"].get((p["low"], d)), D["obs"].get((p["high"], d))) for d in days]
                n = [[D["lines"].get((p["id"], d, k)) for d in days] for k in leads]
                if any(a is None or b is None or a[truth] is None or b[truth] is None for a, b in o) or any(x is None for r in n for x in r):
                    continue
                usable += 1
                if cold and any(x["tmax"] is None or x["tmax"] > S["cold_tmax_c"] for ab in o for x in ab):
                    continue
                lo, hi = sum(a[truth] for a, _ in o), sum(b[truth] for _, b in o)
                if (lo + hi) / 2 < S["pair_mean_total_mm"]:
                    continue
                zl, zh, fix = D["elev"][p["low"]], D["elev"][p["high"]], []
                for r in n:
                    fl, fh = (sum(w * float(core.factor(ln, z)) for w, ln in r) for z in (zl, zh))
                    fix.append(math.log(fh / fl) if fl > 0 and fh > 0 else 0.0)
                cl = D["climo"].get(p["id"])
                out.append({"pair": p["id"], "range": rng, "storm": (rng, days[0]), "day": days[0].toordinal(), "lo": lo, "hi": hi,
                            "R": math.log((hi + C_MM) / (lo + C_MM)), "fix": fix, "climo": math.log(cl) if cl else None})
    return out, possible, usable


def by_storm(ps, value):
    """Average within each range-storm first. Returns (values, day of each, range of each)."""
    g = defaultdict(list)
    for x in ps:
        g[x["storm"]].append(x)
    keys = sorted(g, key=lambda k: (k[1], k[0]))
    return (np.array([np.mean([value(x) for x in g[k]]) for k in keys]), np.array([k[1].toordinal() for k in keys]), [k[0] for k in keys])


def gain(x):
    return float(np.mean([abs(x["R"]) - abs(x["R"] - f) for f in x["fix"]]))


# ------------------------------------------------------------------ ranges
def ratio_range(num_, den, day, conf, base_num=None, base_den=None):
    """sum(num)/sum(den), minus the baseline's when given, with the wider of 7-day widened and 3-day plain block ranges."""
    B, lows, highs, pt = RULES["bootstrap"], [], [], None
    arms = [(np.asarray(num_, float), np.asarray(den, float))] + ([(np.asarray(base_num, float), np.asarray(base_den, float))] if base_num is not None else [])
    if any(d.sum() <= 0 for _, d in arms):
        return {"value": None, "low": None, "high": None}
    for size in B["blocks_days"]:
        _, b = np.unique(np.asarray(day) // size, return_inverse=True)
        k = int(b.max()) + 1
        if k < 2:
            return {"value": None, "low": None, "high": None}
        w = np.random.default_rng(B["seed"]).multinomial(k, np.full(k, 1 / k), B["draws"])
        n, d = zip(*[(np.bincount(b, x, k), np.bincount(b, y, k)) for x, y in arms])
        pt = n[0].sum() / d[0].sum() - (n[1].sum() / d[1].sum() if len(arms) > 1 else 0)
        dn, dd = [w @ x for x in n], [w @ y for y in d]
        ok = np.all([x > 0 for x in dd], axis=0)
        v = dn[0][ok] / dd[0][ok] - (dn[1][ok] / dd[1][ok] if len(arms) > 1 else 0)
        lo, hi = interval(pt, v, 1 - ok.mean(), k, conf, size == B["blocks_days"][0], {"independence": B})
        if lo is None:
            return {"value": float(pt), "low": None, "high": None}
        lows.append(lo)
        highs.append(hi)
    return {"value": float(pt), "low": min(lows), "high": max(highs)}


def mean_range(v, day):
    return ratio_range(v, np.ones(len(v)), day, RULES["bootstrap"]["conf_main"])


# ------------------------------------------------------------------ counts (safe to print)
def counts(D, winter, leads, forward):
    M, w = RULES["minimums"], RULES["winters"][winter]
    ps, possible, usable = pair_storms(D, winter, leads)
    a, b = date.fromisoformat(w["from"]), date.fromisoformat(w["to"])
    have = {(d, k) for _, d, k in D["lines"] if a <= d <= b and k in leads}
    c = {"pairs": len({x["pair"] for x in ps}), "ranges": len({x["range"] for x in ps}), "range_storms": len({x["storm"] for x in ps}),
         "event_weeks": len({x["day"] // 7 for x in ps}), "pair_storms": len(ps), "possible": possible,
         "usable_share": usable / possible if possible else 0.0, "cycle_presence": len(have) / (((b - a).days + 1) * len(leads))}
    need = {"event_weeks": M["replicate_event_weeks"] if w["role"] == "replicate" else M["decide_event_weeks"]}
    if w["role"] != "replicate":
        need |= {"pairs": M["pairs"], "ranges": M["ranges"], "range_storms": M["range_storms"]}
    need |= {"usable_share": M["usable_pair_storm_share"], "cycle_presence": M["cycle_presence"]}
    return {**c, "short": {k: [c[k], v] for k, v in need.items() if c[k] < v}}


# ------------------------------------------------------------------ guard measures
def hits(f, o, thr):
    f, o = np.asarray(f) >= thr, np.asarray(o) >= thr
    return f & o, f | o, f, o


def skill(f, o, thr):
    h, u, fy, oy = hits(f, o, thr)
    H, U, F, O = (int(x.sum()) for x in (h, u, fy, oy))
    div = lambda a, b: a / b if b else None  # noqa: E731
    return {"n": len(oy), "events": O, "pod": div(H, O), "far": div(F - H, F), "csi": div(H, U), "freq_bias": div(F, O),
            "brier": div(U - H, len(oy))}                     # yes/no forecasts: Brier is the error rate (misses + false alarms) / n


def csi_change(live, fix, o, day, thr):
    a, b = hits(fix, o, thr), hits(live, o, thr)
    return ratio_range(a[0], a[1], day, RULES["bootstrap"]["conf_guard"], b[0], b[1])


def log_bias(f, o):
    return math.log(np.sum(f) / np.sum(o)) if np.sum(f) > 0 and np.sum(o) > 0 else None


def harm(live, fix, o, day, thresholds):
    """Reasons this change is a harm here (rule 6 of the text)."""
    V, why, ch = RULES["verdict"], [], {}
    for t in thresholds:
        c = ch[str(t)] = csi_change(live, fix, o, day, t)
        if c["high"] is not None and c["value"] <= -V["guard_csi_harm"] and c["high"] < 0:
            why.append(f"CSI at {t} worse by {-c['value']:.3f}, range wholly below 0")
    return why, ch


def bias_rise(live, fix, o):
    a, b = log_bias(live, o), log_bias(fix, o)
    return None if a is None or b is None else abs(b) - abs(a)


def guard_rows(D, winter, leads, kind):
    w = RULES["winters"][winter]
    a, b = date.fromisoformat(w["from"]), date.fromisoformat(w["to"])
    where = D["tier"] if kind == "snotel" else D["boards"]
    need = ("water_mm", "g", "obs_mm") + (("rho_live", "rho_fix") if kind == "snotel" else ("obs_snow_in", "live_snow_in", "fix_snow_in"))
    rows = [r for r in D["guard"] if r["kind"] == kind and r["station"] in where and r["lead"] in leads and a <= r["date"] <= b]
    kept = [r for r in rows if all(r[k] is not None for k in need)]
    return kept, len(rows) - len(kept)


def col(rows, f):
    return np.array([f(r) for r in rows], float)


def tiers(D, winter, leads):
    M, T, V, out = RULES["minimums"], RULES["thresholds"], RULES["verdict"], {}
    rows, dropped = guard_rows(D, winter, leads, "snotel")
    for t in ("below", "mid", "above"):
        r = [x for x in rows if D["tier"][x["station"]] == t]
        ev = [x for x in r if x["obs_mm"] >= 10]
        e = {"events": len({(x["station"], x["date"]) for x in ev}), "event_weeks": len({x["date"].toordinal() // 7 for x in ev}), "rows": len(r)}
        if e["events"] < M["guard_events_10mm"] or e["event_weeks"] < M["guard_event_weeks"]:
            out[t] = {**e, "status": "not checked"}
            continue
        o, day = col(r, lambda x: x["obs_mm"]), col(r, lambda x: x["date"].toordinal()).astype(int)
        live, fix = col(r, lambda x: x["water_mm"]), col(r, lambda x: x["water_mm"] * x["g"])
        why, ch = harm(live, fix, o, day, T["water_mm"])
        rise = bias_rise(live, fix, o)
        if rise is None or rise > V["max_log_bias_rise"]:
            why.append("water is further from the gauge: |ln(forecast/observed)| up by more than the limit")
        mlive, mfix = live * col(r, lambda x: x["rho_live"]), fix * col(r, lambda x: x["rho_fix"])
        e["map"] = {"log_bias_live": log_bias(mlive, o), "log_bias_fix": log_bias(mfix, o)}
        if t == "above":
            wet = [max(0.0, x) if x is not None else None for x in e["map"].values()]
            e["map"]["wet_rise"] = None if None in wet else wet[1] - wet[0]
            if e["map"]["wet_rise"] is None or e["map"]["wet_rise"] > V["max_top_wet_bias_rise"]:
                why.append("the map (g x rho) is wetter above mid than today's by more than the limit")
        detail = {}
        for name, sel in [("all", lambda x: True)] + [(f"lead {k}", lambda x, k=k: x["lead"] == k) for k in leads] + [(k, lambda x, k=k: x["type"] == k) for k in ("cold", "warm")]:
            m = np.array([sel(x) for x in r])
            detail[name] = {f"{thr} mm": {"live": skill(live[m], o[m], thr), "fix": skill(fix[m], o[m], thr)} for thr in T["water_mm"] + T["water_mm_print_only"]}
        e["binds"] = {"g": share([at(x["g"], *RULES["arithmetic"]["g_limits"]) for x in r]),
                      **{k: share([at(x[k], RULES["arithmetic"]["rho_max"]) for x in r]) for k in ("rho_live", "rho_fix")}}
        out[t] = {**e, "status": "harm" if why else "ok", "why": why, "log_bias_live": log_bias(live, o), "log_bias_fix": log_bias(fix, o),
                  "csi_change": ch, "skill": detail}
    return out, dropped


def low_boards(D, winter, leads):
    """Set L: may the change act below mid?"""
    M, T, V = RULES["minimums"], RULES["thresholds"], RULES["verdict"]
    r, dropped = guard_rows(D, winter, leads, "board")
    snow_o, sl, sf = (col(r, lambda x, k=k: x[k]) for k in ("obs_snow_in", "live_snow_in", "fix_snow_in"))
    four = T["snow_in_clear"]
    e = {"rows": len(r), "dropped": dropped, "boards": len({x["station"] for x in r}),
         "event_weeks": len({x["date"].toordinal() // 7 for x in r if x["obs_snow_in"] >= four}),
         "discordant": len({(x["station"], x["date"]) for x in r if (x["live_snow_in"] >= four) != (x["fix_snow_in"] >= four)})}
    if e["event_weeks"] < M["board_event_weeks"] or e["boards"] < M["boards"] or e["discordant"] < M["board_discordant_4in"]:
        return {**e, "status": "not checked"}
    o, day = col(r, lambda x: x["obs_mm"]), col(r, lambda x: x["date"].toordinal()).astype(int)
    live, fix = col(r, lambda x: x["water_mm"]), col(r, lambda x: x["water_mm"] * x["g"])
    why, ch = harm(sl, sf, snow_o, day, T["snow_in_harm"])
    rise = bias_rise(live, fix, o)
    if rise is None or rise > V["max_log_bias_rise"]:
        why.append("base water is further from the gauge by more than the limit")
    wet = np.maximum(np.maximum(live, fix), o) >= RULES["storm"]["station_gain_mm"]
    err = [float(np.mean(np.abs(np.log((f[wet] + C_MM) / (o[wet] + C_MM))))) for f in (live, fix)]
    short = []
    if not err[1] < err[0]:
        short.append("average log error on base water is not lower")
    if ch[str(four)]["value"] is None or ch[str(four)]["value"] < 0:
        short.append(f"CSI at {four} in is lower")
    return {**e, "status": "harm" if why else "not better" if short else "clear", "why": why + short, "log_error_live": err[0], "log_error_fix": err[1], "csi_change": ch,
            "skill": {f"{t} in": {"live": skill(sl, snow_o, t), "fix": skill(sf, snow_o, t)} for t in T["snow_in"] + T["snow_in_print_only"]}}


def guard_counts(D, winter, leads):
    """The sample behind the guard tiers, set L and the cold-storm check. Counts only: no hit rate, bias, gain or direction."""
    M = RULES["minimums"]

    def shown(c, need):
        return {**c, "short": {k: [c[k], v] for k, v in need.items() if c[k] < v}}
    rows, dropped = guard_rows(D, winter, leads, "snotel")
    out = {"tiers": {}, "guard_rows_dropped": dropped}
    for t in ("below", "mid", "above"):
        r = [x for x in rows if D["tier"][x["station"]] == t]
        ev = [x for x in r if x["obs_mm"] >= 10]
        out["tiers"][t] = shown({"stations": len({x["station"] for x in r}), "rows": len(r), "events": len({(x["station"], x["date"]) for x in ev}),
                                 "event_weeks": len({x["date"].toordinal() // 7 for x in ev})},
                                {"events": M["guard_events_10mm"], "event_weeks": M["guard_event_weeks"]})
    r, dropped = guard_rows(D, winter, leads, "board")
    four = RULES["thresholds"]["snow_in_clear"]
    out["low_boards"] = shown({"rows": len(r), "dropped": dropped, "boards": len({x["station"] for x in r}),
                               "event_weeks": len({x["date"].toordinal() // 7 for x in r if x["obs_snow_in"] >= four}),
                               "discordant": len({(x["station"], x["date"]) for x in r if (x["live_snow_in"] >= four) != (x["fix_snow_in"] >= four)})},
                              {"boards": M["boards"], "event_weeks": M["board_event_weeks"], "discordant": M["board_discordant_4in"]})
    cold, _, _ = pair_storms(D, winter, leads, truth="swe", cold=True)
    out["cold_pillow"] = shown({"range_storms": len({x["storm"] for x in cold}), "pair_storms": len(cold)}, {"range_storms": M["cold_range_storms"]})
    return out


def pairs_left_out(D, winter, leads):
    """Pairs with no pair-storm in this winter, and why: days without a usable gauge gain at each end, storms possible and usable."""
    w = RULES["winters"][winter]
    a, b = date.fromisoformat(w["from"]), date.fromisoformat(w["to"])
    span = [a + timedelta(days=i) for i in range((b - a).days + 1)]
    seen = {x["pair"] for x in pair_storms(D, winter, leads)[0]}
    out = {}
    for p in (q for q in D["pairs"] if q["id"] not in seen):
        # The storms of the whole range, but only this pair's own cases.
        cases = [(all((o := D["obs"].get((p[s], d))) and o["prec"] is not None for s in ("low", "high") for d in days),
                  all((p["id"], d, k) in D["lines"] for d in days for k in leads)) for days in storms(D, p["range"], winter)]
        out[p["id"]] = {"range": p["range"], "days": len(span), "storms": len(cases), "storms_with_both_gauges": sum(g for g, _ in cases),
                        "storms_with_nbm": sum(n for _, n in cases), "storms_usable": sum(g and n for g, n in cases),
                        **{f"days_without_gauge_{s}": sum((o := D["obs"].get((p[s], d))) is None or o["prec"] is None for d in span) for s in ("low", "high")}}
    return out


# ------------------------------------------------------------------ printed only: never part of a verdict
def share(flags):
    return float(np.mean(flags)) if len(flags) else None


def at(v, *limits):
    return any(abs(v - x) < 1e-4 for x in limits)             # the extractor rounds to 5 places


def printed(D, winter, leads, ps):
    """Where the numbers came from (source labels, limits) and the gain by range and by the pair's distance."""
    n = {"nbm-day": 0, "flat: no-fit": 0, "missing (dropped)": 0}
    binds = []
    for rng in sorted({p["range"] for p in D["pairs"]}):
        for days in storms(D, rng, winter):
            for p in (q for q in D["pairs"] if q["range"] == rng):
                for x in (D["lines"].get((p["id"], d, k)) for d in days for k in leads):
                    n["missing (dropped)" if x is None else "nbm-day" if x[1].ok else "flat: no-fit"] += 1
                    if x is not None and x[1].ok:
                        binds.append(any(at(float(core.factor(x[1], D["elev"][p[s]])), *RULES["arithmetic"]["g_limits"]) for s in ("low", "high")))
    total = sum(n.values())

    def group(sel):
        g = [x for x in ps if sel(x)]
        v = by_storm(g, gain)[0] if g else []
        return {"pairs": len({x["pair"] for x in g}), "range_storms": len(v), "gain": float(np.mean(v)) if len(v) else None}
    km = D["km"]
    return {"pair_day_leads": total, "source_share": {k: v / total if total else None for k, v in n.items()}, "g_limit_binds": share(binds),
            "by_range": {r: group(lambda x, r=r: x["range"] == r) for r in sorted({x["range"] for x in ps})},
            "by_distance_km": {**{f"{a}-{b}": group(lambda x, a=a, b=b: km[x["pair"]] is not None and a < km[x["pair"]] <= b) for a, b in ((0, 5), (5, 10), (10, 15))},
                               "not given": group(lambda x: km[x["pair"]] is None)}}


# ------------------------------------------------------------------ verdict
def evaluate(D, leads, forward=False):
    M, V = RULES["minimums"], RULES["verdict"]
    main = next(k for k, w in RULES["winters"].items() if w["role"] == ("forward" if forward else "decide"))
    c = {main: counts(D, main, leads, forward)}
    old = None if forward else next(k for k, w in RULES["winters"].items() if w["role"] == "replicate")
    if old:
        c[old] = counts(D, old, leads, forward)
    if any(x["short"] for x in c.values()):
        return {"counts": c, "main": "UNINFORMATIVE", "why": ["below the sample minimums"]}
    ps, _, _ = pair_storms(D, main, leads)
    v, day, rng = by_storm(ps, gain)
    r = mean_range(v, day)
    live = by_storm(ps, lambda x: abs(x["R"]))[0].mean()
    sl, sf = -by_storm(ps, lambda x: x["R"])[0].mean(), by_storm(ps, lambda x: float(np.mean(x["fix"])) - x["R"])[0].mean()
    rngs = np.array(rng)
    loo = {k: float(v[rngs != k].mean()) for k in sorted(set(rng))}
    cold, _, _ = pair_storms(D, main, leads, truth="swe", cold=True)
    cv = by_storm(cold, gain)[0] if cold else np.array([])
    t, dropped = tiers(D, main, leads)
    L = low_boards(D, main, leads)
    lost, fails = [], []
    if r["low"] is None or r["low"] <= 0:
        lost.append("the range of the gain is not wholly above 0")
    if r["value"] is None or r["value"] < V["min_relative_gain"] * live:
        lost.append("the gain is under 10% of LIVE's error")
    replicate = None
    if old:
        replicate = float(by_storm(pair_storms(D, old, leads)[0], gain)[0].mean())
        if replicate <= 0:
            lost.append("the earlier winter does not agree")
    if len(cv) < M["cold_range_storms"] or cv.mean() <= 0:
        lost.append("the pillow in cold storms does not agree, or has too few storms")
    if min(loo.values()) <= 0:
        lost.append("the gain rests on one range")
    if r["high"] is not None and r["high"] < 0:
        fails.append("the range of the gain is wholly below 0")
    if abs(sf) > abs(sl):
        fails.append("FIX's average signed error is larger than LIVE's (overshoot)")
    fails += [f"{k}: {w}" for k, x in t.items() if x["status"] == "harm" for w in x["why"]]
    verdict = "FAIL" if fails else "UNINFORMATIVE" if lost else "PASS"
    ok = verdict == "PASS"
    side = {"above": "on, labelled estimate" if ok and t["above"]["status"] == "ok" else "off" if verdict == "FAIL" else "preview only",
            "below": "on" if ok and L["status"] == "clear" and t["below"]["status"] == "ok" else "off" if verdict == "FAIL" or L["status"] == "harm" else "preview only"}
    n = {k: int((rngs == k).sum()) for k in loo}
    clim = [x for x in ps if x["climo"] is not None]
    return {"counts": c, "main": verdict, "why": fails + lost, "allowed": side, "gain": r, "live_error": float(live), "signed_error": {"live": float(sl), "fix": float(sf)},
            "replicate_gain": replicate, "cold_pillow": {"range_storms": len(cv), "gain": float(cv.mean()) if len(cv) else None}, "without_range": loo,
            "stays_flat": [k for k in loo if n[k] >= M["range_flat_min_storms"] and v[rngs == k].mean() < 0],
            "pooled_ratio": {"observed": sum(x["hi"] for x in ps) / max(1e-9, sum(x["lo"] for x in ps)), "live": 1.0,
                             "fix": float(np.exp(np.mean([np.mean(x["fix"]) for x in ps])))},
            "gain_over_climo": mean_range(*by_storm(clim, lambda x: float(np.mean([abs(x["R"] - x["climo"]) - abs(x["R"] - f) for f in x["fix"]])))[:2]) if clim else None,
            "printed_only": printed(D, main, leads, ps), "tiers": t, "guard_rows_dropped": dropped, "low_boards": L}


def run(D, forward=False):
    out = {"near": evaluate(D, RULES["leads"]["near"], forward)}
    if out["near"]["main"] == "PASS":                              # far is read only after near passes
        out["far"] = evaluate(D, RULES["leads"]["far"], forward)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("data")
    ap.add_argument("--lists", default=str(HERE / "lists.json"))
    ap.add_argument("--score", action="store_true")
    ap.add_argument("--forward", action="store_true")
    ap.add_argument("--out")
    a = ap.parse_args()
    if not Path(a.lists).exists():
        raise Refused(f"{a.lists} is missing: freeze the station lists first (freeze_lists.py)")
    look = next(w["look"] for w in RULES["winters"].values() if w["role"] == "forward")
    if a.forward and datetime.now().date().isoformat() < look:
        raise Refused(f"set F is read once, on {look}, and not before")
    if a.score and (not a.out or Path(a.out).exists()):
        raise Refused("--score needs --out, and that file must not exist: one scoring run per set")
    D = load(a.data, json.loads(Path(a.lists).read_text()), a.forward)
    print("rules", RULES["id"], hashlib.sha256((HERE / "ewg-1.json").read_bytes()).hexdigest()[:16])
    roles = ("forward",) if a.forward else ("decide", "replicate")
    c = {g: {k: counts(D, k, RULES["leads"][g], a.forward) for k, w in RULES["winters"].items() if w["role"] in roles} for g in ("near", "far")}
    print(json.dumps(c, indent=1))
    if not a.score:                       # after the main counts: held.py check-minimums reads only the first block
        judged = [k for k, w in RULES["winters"].items() if w["role"] == ("forward" if a.forward else "decide")]
        print("guard, set L and cold-storm samples (a short one is \"not checked\", it does not stop the run)")
        print(json.dumps({g: {k: guard_counts(D, k, RULES["leads"][g]) for k in judged} for g in ("near", "far")}, indent=1))
        print("pairs with no usable storm")
        print(json.dumps({g: {k: pairs_left_out(D, k, RULES["leads"][g]) for k in c[g]} for g in ("near", "far")}, indent=1))
        return
    if any(x["short"] for x in c["near"].values()):
        raise Refused("a minimum is not met: UNINFORMATIVE, and no gain is computed")
    res = run(D, a.forward)
    Path(a.out).write_text(json.dumps({"rules": RULES["id"], **res}, indent=1) + "\n")
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
