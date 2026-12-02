#!/usr/bin/env python3
"""Score the terrain downscale against SNOTEL with the PRE-REGISTERED gates (scripts/verify/downscale_gates.json, dsg-1;
claude/downscale-gates-2026-12-01.md). Plain arithmetic; no fitting, nothing tuned to the result.

    python3 scripts/verify/downscale_score.py station_days.csv [--gates scripts/verify/downscale_gates.json]

Input: one row per (station, valid day, cycle, lead bin), CSV with columns
  station       SNOTEL triplet, e.g. 766:UT:SNTL
  elev_ft       surveyed station elevation
  date          valid local day YYYY-MM-DD (06Z-06Z window, see the gates)
  cycle         "00z" | "12z"
  lead_h        hours from the cycle to the END of the valid window
  nbm_version   "v4.2" | "v4.3" | "v5.0"
  obs_mm        dSWE after the gates' QC; EMPTY when QC dropped it (dropped, never zero)
  cell_mm       nearest-cell NBM liquid; EMPTY when the cycle is missing
  ds_mm         downscaled liquid; EMPTY when missing
  paid          must be 0 on every row (no paid source in any score)
Rows with any of obs/cell/ds missing are dropped and counted (missing is not zero). Everything else that looks wrong
stops the run (failures are loud).
"""
from __future__ import annotations

import csv
import json
import math
import sys
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np

GATES = Path(__file__).with_name("downscale_gates.json")


class ScoreError(SystemExit):
    pass


# ------------------------------------------------------------------ input
def load(path):
    rows, dropped = [], 0
    with open(path, newline="") as f:
        for i, r in enumerate(csv.DictReader(f)):
            if str(r.get("paid", "0")).strip() not in ("0", ""):
                raise ScoreError(f"row {i}: paid source in the table; refusing (no paid data in any score)")
            if r.get("cycle") not in ("00z", "12z"):
                raise ScoreError(f"row {i}: cycle {r.get('cycle')!r} is not 00z/12z")
            vals = {}
            for k in ("obs_mm", "cell_mm", "ds_mm"):
                v = (r.get(k) or "").strip()
                vals[k] = float(v) if v else None
            if any(v is None for v in vals.values()):
                dropped += 1
                continue
            if any(not math.isfinite(v) or v < 0 for v in vals.values()):
                raise ScoreError(f"row {i}: non-finite or negative value {vals}")
            rows.append({"station": r["station"], "elev_ft": float(r["elev_ft"]), "date": date.fromisoformat(r["date"]),
                         "cycle": r["cycle"], "lead_h": float(r["lead_h"]), "ver": r["nbm_version"], **vals})
    key = [(x["station"], x["date"], x["cycle"], x["lead_h"]) for x in rows]
    if len(set(key)) != len(key):
        raise ScoreError("duplicate (station, date, cycle, lead) rows; each station-day is scored once")
    return rows, dropped


def lead_bin(h, bins):
    for lo, hi in bins:
        if lo <= h < hi:
            return (lo, hi)
    return None


# ------------------------------------------------------------------ scores
def table(f, o, thr):
    fy, oy = f >= thr, o >= thr
    return {"hits": int((fy & oy).sum()), "fa": int((fy & ~oy).sum()), "miss": int((~fy & oy).sum()), "cn": int((~fy & ~oy).sum())}


def csi(t):
    d = t["hits"] + t["fa"] + t["miss"]
    return t["hits"] / d if d else float("nan")


def summary(f, o, thr):
    t = table(f, o, thr)
    n = sum(t.values())
    pod = t["hits"] / (t["hits"] + t["miss"]) if t["hits"] + t["miss"] else float("nan")
    far = t["fa"] / (t["hits"] + t["fa"]) if t["hits"] + t["fa"] else float("nan")
    return {**t, "n": n, "POD": pod, "FAR": far, "CSI": csi(t), "Brier_det_error_rate": (t["fa"] + t["miss"]) / n if n else float("nan")}


def block_of(d: date, days=7):
    return d.toordinal() // days


def boot_dcsi(o, c, s, blocks, thr, n=2000, seed=0):
    """7-day blocks shared across stations, resampled with replacement; aggregate contingency each draw."""
    rng = np.random.default_rng(seed)
    ub = np.unique(blocks)
    idx = {b: np.where(blocks == b)[0] for b in ub}
    out = np.empty(n)
    for k in range(n):
        sel = np.concatenate([idx[b] for b in rng.choice(ub, len(ub), replace=True)])
        out[k] = csi(table(s[sel], o[sel], thr)) - csi(table(c[sel], o[sel], thr))
    out = out[np.isfinite(out)]
    return float(np.quantile(out, 0.025)), float(np.quantile(out, 0.975))


def loso(o, c, s, st, thr):
    res = {}
    for x in np.unique(st):
        m = st != x
        res[str(x)] = csi(table(s[m], o[m], thr)) - csi(table(c[m], o[m], thr))
    return res


def mcnemar(o, c, s, thr):
    """b = ds right and cell wrong, cc = the reverse; exact two-sided binomial p on b vs cc."""
    oy = o >= thr
    rc, rs = (c >= thr) == oy, (s >= thr) == oy
    b, cc = int((rs & ~rc).sum()), int((rc & ~rs).sum())
    n = b + cc
    if n == 0:
        return b, cc, 1.0
    k = min(b, cc)
    p = sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n * 2
    return b, cc, min(1.0, p)


# ------------------------------------------------------------------ gates
def g1(sub, g, thr):
    o = np.array([x["obs_mm"] for x in sub])
    c = np.array([x["cell_mm"] for x in sub])
    s = np.array([x["ds_mm"] for x in sub])
    ev = [x for x in sub if x["obs_mm"] >= thr]
    b, cc, _ = mcnemar(o, c, s, thr)
    have = {"obs_yes": len(ev), "event_blocks": len({block_of(x["date"]) for x in ev}),
            "stations": len({x["station"] for x in sub}), "discordant": b + cc}
    need = {"obs_yes": g["min_obs_yes_station_days"], "event_blocks": g["min_distinct_7day_blocks_with_event"],
            "stations": g["min_stations"], "discordant": g["min_discordant_pairs"]}
    short = {k: need[k] - have[k] for k in need if have[k] < need[k]}
    return not short, have, short


def g2(sub, g, thr, resamples):
    o = np.array([x["obs_mm"] for x in sub]); c = np.array([x["cell_mm"] for x in sub]); s = np.array([x["ds_mm"] for x in sub])
    st = np.array([x["station"] for x in sub]); bl = np.array([block_of(x["date"]) for x in sub])
    d = csi(table(s, o, thr)) - csi(table(c, o, thr))
    lo, hi = boot_dcsi(o, c, s, bl, thr, resamples)
    lv = loso(o, c, s, st, thr)
    pos = sum(v > 0 for v in lv.values()) / len(lv)
    neg = sum(v < 0 for v in lv.values()) / len(lv)
    b, cc, p = mcnemar(o, c, s, thr)
    better = lo > 0 and pos >= 0.70 and p < 0.05 and b > cc
    worse = hi < 0 and neg >= 0.70 and p < 0.05 and cc > b
    return {"dCSI": d, "ci95": [lo, hi], "loso_pos": pos, "loso_neg": neg, "mcnemar_ds_right": b, "mcnemar_cell_right": cc,
            "p": p, "call": "better" if better else "worse" if worse else "no detectable difference",
            "cell": summary(c, o, thr), "ds": summary(s, o, thr)}


def storms(sub, thr=2.5):
    """Region-day storm days from truth (>= 50% of reporting stations at thr), merged over 1-day gaps."""
    byday = defaultdict(list)
    for x in sub:
        byday[x["date"]].append(x["obs_mm"] >= thr)
    wet = sorted(d for d, v in byday.items() if sum(v) >= 0.5 * len(v))
    out, cur = [], []
    for d in wet:
        if cur and (d - cur[-1]).days > 2:
            out.append(cur); cur = []
        cur.append(d)
    if cur:
        out.append(cur)
    return out


def g3(sub, g):
    """Elevation slope of storm-total liquid, forecast vs observed, per qualifying storm."""
    impr, rho = [], []
    for days in storms(sub):
        ds = set(days)
        tot = defaultdict(lambda: [0.0, 0.0, 0.0, 0, None])
        for x in sub:
            if x["date"] in ds:
                t = tot[x["station"]]
                t[0] += x["obs_mm"]; t[1] += x["cell_mm"]; t[2] += x["ds_mm"]; t[3] += 1; t[4] = x["elev_ft"]
        full = [t for t in tot.values() if t[3] == len(days)]     # only stations that reported every storm day
        if len(full) < 6:
            continue
        z = np.array([t[4] for t in full]) / 1000.0
        if z.max() - z.min() < 1.5:
            continue
        ob, ce, dz = (np.array([t[i] for t in full]) for i in (0, 1, 2))
        sl = lambda y: float(np.polyfit(z, y, 1)[0])  # noqa: E731
        so = sl(ob)
        impr.append((days[0], abs(sl(ce) - so) - abs(sl(dz) - so)))
        rk = lambda a: np.argsort(np.argsort(a))  # noqa: E731
        sp = lambda a: float(np.corrcoef(rk(a), rk(ob))[0, 1])  # noqa: E731
        rho.append(sp(dz) - sp(ce))
    n = len(impr)
    if n < g["min_storms"]:
        return {"storms": n, "call": f"sample too small ({n} of {g['min_storms']} storms)"}
    v = np.array([x[1] for x in impr])
    bl = np.array([block_of(x[0]) for x in impr])
    rng = np.random.default_rng(1)
    ub = np.unique(bl)
    means = [v[np.concatenate([np.where(bl == b)[0] for b in rng.choice(ub, len(ub))])].mean() for _ in range(2000)]
    lo, hi = np.quantile(means, [0.025, 0.975])
    share = float((v > 0).mean())
    better = lo > 0 and share >= 0.60 and np.median(rho) > 0
    worse = hi < 0 and share <= 0.40 and np.median(rho) < 0
    return {"storms": n, "mean_slope_err_improvement_mm_per_kft": float(v.mean()), "ci95": [float(lo), float(hi)],
            "share_improved": share, "median_dspearman": float(np.median(rho)),
            "call": "better" if better else "worse" if worse else "no detectable effect"}


def run(rows, gates):
    G = gates["gates"]
    thr = gates["thresholds_mm_per_day"]["primary"]
    bins = [tuple(b) for b in gates["strata"]["lead_bins_h_to_window_end"]]
    res = {}
    for ver in sorted({x["ver"] for x in rows}):
        for cyc in ("12z", "00z"):
            for lb in bins:
                sub = [x for x in rows if x["ver"] == ver and x["cycle"] == cyc and lead_bin(x["lead_h"], bins) == lb]
                if not sub:
                    continue
                ok, have, short = g1(sub, G["G1_sample"], thr)
                r = {"G1_pass": ok, "have": have, "short": short}
                r["G2"] = g2(sub, G["G2_q1_threshold_skill"], thr, G["G2_q1_threshold_skill"]["bootstrap"]["resamples"]) if ok else None
                r["secondary"] = {t: {"cell": summary(np.array([x["cell_mm"] for x in sub]), np.array([x["obs_mm"] for x in sub]), t),
                                      "ds": summary(np.array([x["ds_mm"] for x in sub]), np.array([x["obs_mm"] for x in sub]), t)}
                                  for t in gates["thresholds_mm_per_day"]["secondary"]}
                r["G3"] = g3(sub, G["G3_q2_elevation_gradient"])
                res[f"{ver} {cyc} {lb[0]}-{lb[1]}h"] = r
    # Cross-stratum consistency for the G2 verdict (lead 24-48 h is the gated bin)
    gated = {k: v for k, v in res.items() if k.endswith(f"{bins[0][0]}-{bins[0][1]}h") and v["G2"]}
    calls = {v["G2"]["call"] for v in gated.values()}
    cycles_present = {k.split()[1] for k in gated}
    if not gated:
        verdict = "sample too small in every stratum (G1)"
    elif len(calls) == 1 and calls != {"no detectable difference"} and cycles_present == {"00z", "12z"}:
        verdict = calls.pop()
    else:
        verdict = "no detectable difference (strata disagree, or a cycle missing)"
    return {"gates_version": gates["version"], "primary_threshold_mm": thr, "strata": res, "G2_verdict": verdict}


def main():
    a = sys.argv[1:]
    if not a:
        raise ScoreError(__doc__)
    gp = Path(a[a.index("--gates") + 1]) if "--gates" in a else GATES
    gates = json.loads(gp.read_text())
    rows, dropped = load(a[0])
    if not rows:
        raise ScoreError("no scorable rows")
    out = run(rows, gates)
    out["rows_scored"], out["rows_dropped_missing"] = len(rows), dropped
    print(json.dumps(out, indent=1, default=str))


if __name__ == "__main__":
    main()
