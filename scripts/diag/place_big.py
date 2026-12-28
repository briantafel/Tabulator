#!/usr/bin/env python3
"""Read-only follow-up to error_budget.py (run 52229403921). Never merge. DESCRIPTION OF SEEN DATES, NOT A TEST.
    python3 scripts/diag/place_big.py <pairs.parquet> - <archiveDir>
1. Place: a resort factor from 2024-25 (gauge / our water at that resort over the same for the area's region, leads 1-3, no shrinking, clamp 0.5-2) applied to 2025-26 + this season.
   Known before: runs 46332499715 and 46726877990 (per-resort amounts nearer, CSI at 2.5 and 10 mm unmoved; the neighbour version FAILED). New here only: 25 and 50 mm days, and whether
   it holds where the station really stands for the resort (within 5 km).
2. Pillow: on big forecast days, the water the gauge caught and the pillow did not, by what the day was at the station (rain / mixed / no rise but cold / snow).
"""
import sys
from pathlib import Path

import numpy as np

src = (Path(__file__).parent / "error_budget.py").read_text().split("\nx = load(); print(")[0]
exec(compile(src, "error_budget.py", "exec"))
x = load(); x = sub(x, np.isin(x["reg"], WESTR) & (x["l"] <= 3) & np.isfinite(x["G"]) & np.isfinite(x["S"]))
print("## 1. Place factor on big days, leads 1-3, judged winters")
print("| rows | truth | mm | rows/dates/storms (either version calls it) | fell/said now > with place | mean abs miss now > with place, change (90% by storm) | CSI now > with place, change (90%) | freq bias now > with place |\n|" + "---|" * 8)
tr, ju = x["sp"] == "train", x["sp"] != "train"
csi = lambda h, f, o: h / np.maximum(f + o - h, 1e-9)  # noqa: E731
for truth in ("G", "S"):
    p = np.full(len(x["F"]), np.nan)
    for r in np.unique(x["reg"]):
        a = x["reg"] == r; base = x[truth][a & tr].sum() / max(x["F"][a & tr].sum(), 1e-9)
        for i in np.unique(x["rid"][a]):
            m = x["rid"] == i
            if (m & tr).sum() > 200: p[m] = np.clip(x[truth][m & tr].sum() / x["F"][m & tr].sum() / base, .5, 2)
    N = x["F"] * p
    for nm, k in (("West", np.ones(len(p), bool)), ("West, station within 5 km", x["km"] <= 5), ("West without Bear Valley, Northstar, Homewood", ~np.isin(x["rid"], ("bear-valley", "northstar", "homewood"))),
                  ("California", x["reg"] == "California"), ("California, station within 5 km", (x["reg"] == "California") & (x["km"] <= 5)), ("Utah", x["reg"] == "Utah")):
        k = k & ju & np.isfinite(p)
        for t in (10, 25, 50):
            s = k & ((x["F"] >= t) | (N >= t))
            if s.sum() < 15: print(f"| {nm} | {truth} | {t} | {s.sum()} rows: too few |"); continue
            pool = np.flatnonzero(k); d, F, n, O, u = x["d"][pool], x["F"][pool], N[pool], x[truth][pool], s[pool]
            b = blocks(d, d[u], True); q = b.max() + 1; I = np.random.default_rng(5).integers(0, q, (NB, q)); B = lambda c: np.bincount(b, c.astype(float), q)[I].sum(1)  # noqa: E731,B023
            m0, m1, e, f, g = abs(F - O) * u, abs(n - O) * u, O >= t, F >= t, n >= t
            dm = (B(m1) - B(m0)) / np.maximum(B(u), 1); dc = csi(B(g & e), B(g), B(e)) - csi(B(f & e), B(f), B(e)); r = lambda v: f"{np.percentile(v, 5):+.3f} to {np.percentile(v, 95):+.3f}"  # noqa: E731
            c0, c1 = csi((f & e).sum(), f.sum(), e.sum()), csi((g & e).sum(), g.sum(), e.sum())
            print(f"| {nm} | {'gauge' if truth == 'G' else 'swe'} | {t} | {u.sum()}/{len(np.unique(d[u]))}/{q} | {O[f].sum() / F[f].sum():.2f} > {O[g].sum() / n[g].sum():.2f} | {m0.sum() / u.sum():.1f} > {m1.sum() / u.sum():.1f}, {(m1 - m0).sum() / u.sum():+.2f} ({r(dm)}) | {c0:.3f} > {c1:.3f}, {c1 - c0:+.3f} ({r(dc)}) | {f.sum() / e.sum():.2f} > {g.sum() / e.sum():.2f} |")
ser, _ = snotel()
print("\n## 2. Gauge water the pillow did not gain, big forecast days, judged, leads 1-3 (share of the gauge total)")
print("| area | F >= | rows | gauge | pillow | rain at the station | mixed | no rise but cold | snow | no class |\n|" + "---|" * 10)
n = x["d"].astype(int); cl = np.full(len(n), "none", object)
for i in np.flatnonzero(ju & (x["F"] >= 25)):
    g = lambda v, d: ser.get((x["st"][i], v), {}).get(d)  # noqa: E731
    v = [g("precip_accum", n[i]), g("precip_accum", n[i] + 1), g("snow_depth", n[i]), g("snow_depth", n[i] + 1)]
    if None in v: continue
    P, H, a, b = v[1] - v[0], v[3] - v[2], g("temp_max", n[i]), g("temp_min", n[i])
    if P < 5 or P > 150 or abs(H) > 150: continue
    cl[i] = "snow" if H >= max(2, .3 * P) else "mixed" if H > 0 else "none" if a is None or b is None else "rain" if (a + b) / 2 >= 1 else "cold"
for ar, k in (("West", np.ones(len(n), bool)), ("California", x["reg"] == "California")):
    for t in (25, 50):
        m = k & ju & (x["F"] >= t); T = x["G"][m].sum(); f = lambda c: f"{(x['G'] - x['S'])[m & (cl == c)].sum() / T:+.2f} of {x['G'][m & (cl == c)].sum() / T:.2f} (n {(m & (cl == c)).sum()})"  # noqa: E731
        print(f"| {ar} | {t} | {m.sum()} | {T:.0f} | {x['S'][m].sum():.0f} | " + " | ".join(f(c) for c in ("rain", "mixed", "cold", "snow", "none")) + " |")
