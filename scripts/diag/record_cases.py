#!/usr/bin/env python3
"""Read-only follow-up: which resorts and storms were behind the record alarm (run 52232680906), and the 50 mm+ budget without the resorts whose station stands far from them. Never merge.
    python3 scripts/diag/record_cases.py <pairs.parquet> - <archiveDir>"""
import sys
from pathlib import Path

import numpy as np

src = (Path(__file__).parent / "error_budget.py").read_text().split("\nx = load(); print(")[0]
exec(compile(src, "error_budget.py", "exec"))
x = load(); ju = x["sp"] != "train"
C = (x["reg"] == "California") & ju & (x["l"] <= 3)
show(sub(x, C & (x["rid"] != "bear-valley")), "California without Bear Valley, judged, leads 1-3")
show(sub(x, C & (x["km"] <= 5)), "California, station within 5 km, judged, leads 1-3")
show(sub(x, np.isin(x["reg"], WESTR) & ju & (x["l"] <= 3) & (x["km"] <= 5)), "West, station within 5 km, judged, leads 1-3")
show(sub(x, np.isin(x["reg"], WESTR) & ju & (x["l"] <= 3) & (x["rid"] != "bear-valley")), "West without Bear Valley, judged, leads 1-3")
ser, _ = snotel(); k = {(a, int(b), int(c)): i for i, (a, b, c) in enumerate(zip(x["rid"], x["d"].astype(int), x["l"]))}
gain = {}
print("\n## 2, 3 and 4-day totals of 50 mm+ above the station's record before the issue: resort, first day, days, ours, gauge fell, swe fell, record")
for i in np.flatnonzero((x["l"] == 1) & ju & np.isin(x["reg"], WESTR)):
    for N in (2, 3, 4):
        js = [k.get((x["rid"][i], int(x["d"][i].astype(int)) + n, n + 1)) for n in range(N)]
        if None in js or not np.isfinite(x["G"][js]).all(): continue
        F, d0 = x["F"][js].sum(), int(x["d"][i].astype(int)) - 1
        if F < 50: continue
        if (x["rid"][i], N) not in gain:
            z = [ser.get((x["st"][i], v), {}) for v in ("precip_accum", "swe")]; g = {}
            for y in z:
                for d in y:
                    if d + N in y and 0 <= y[d + N] - y[d] <= 150 * N: g[d + N] = max(g.get(d + N, 0), y[d + N] - y[d])
            gain[(x["rid"][i], N)] = g
        old = [v for d, v in gain[(x["rid"][i], N)].items() if d <= d0]
        if len(old) >= 300 and F > max(old): print("record", x["rid"][i], x["d"][i], N, f"{F:.0f} {x['G'][js].sum():.0f} {x['S'][js].sum():.0f} {max(old):.0f}")
