#!/usr/bin/env python3
"""Read-only follow-up to gem_lead3_mismatch.py. Never merge. DESCRIPTIVE.
    python3 scripts/diag/gem_lead3_which_model.py <pairs.parquet> <raw gem replies dir> <live forecast tars dir> <out dir>

ADDED AFTER SEEING RUN 52186889525. That run (and part A of 52183786126) showed this season's archived lead 3 GEM totals follow lead 4 (GDPS), not lead 2 (RDPS). "Lead 3 is RDPS this season"
rested only on the hourly shape of the values. GDPS files are also issued at single hours up to +84 h now, so an hourly shape does not prove RDPS. Which model is it? Written before this script's first run:

1. Direct check, no truth used. Our live replies hold GEM as served: RDPS up to its reach (+84 h), GDPS after. The Previous Runs value at lead L for hour V comes from the run that started 24L to 24L+5 h
   (6-hourly model) or 24L to 24L+11 h (12-hourly model) before V. So for one live pass on day D there must be a 6 h block of V where the archive holds the very same run as the live reply, hour for hour, IF both
   come from the same model. For leads 1-4 and each 6 h block (stamps 6b+1..6b+5; the stamp at the block edge can belong to the next run): share of hours equal within 0.05 mm, over hours where either side
   says 0.3 mm or more, all resorts, off and on the HRDPS grid apart.
   Controls: lead 2 must show a block near 1 (RDPS in both); lead 4 must show a block near 1 past the hand-over (GDPS in both). If lead 3 = RDPS it must show such a block too, before the hand-over. If no block
   matches, lead 3 is not the RDPS in the live reply.
2. Per resort, this season: GEM water at leads 2, 3, 4 on the same days. Across resorts: spread (standard deviation) of ln(lead 3 / lead 2) and ln(lead 3 / lead 4), for each winter; and the median
   daily correlation. The model at lead 3 is the one with the small spread.
"""
import csv
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import gem_by_lead_source as S  # noqa: E402
import gem_lead3_mismatch as L  # noqa: E402


def main(pairs, rawdir, live, outdir):
    out = Path(outdir); out.mkdir(exist_ok=True)
    print(__doc__)
    raw = S.raw_gem(rawdir)
    runs = [q for q in L.tars(live) if 14 <= q[1].hour <= 17]
    day = {}
    for q in runs:
        day.setdefault(q[1].date(), q)
    cell, seams, used = {}, [], 0
    for d, (rid, when, p) in day.items():
        rep = L.reply(p)
        now = int(when.timestamp()) // 3600
        d0 = now // 24 * 24                                  # 00Z of the day of the pass
        lo, _, _, n = L.seam(rep, now)
        if n < 20:
            continue
        used += 1
        seams.append(lo - d0)
        for r, (t0, s) in rep.items():
            if r not in raw or L.G not in s:
                continue
            grid = r in L.GRID
            for l in (1, 2, 3, 4):
                for b in range(4 * l - 2, 4 * l + 5):         # blocks from D+l-12 h to D+l+30 h
                    v = d0 + 6 * b + np.arange(1, 6)
                    a = raw[r][l, v - S.H0] if v[0] >= S.H0 and v[-1] - S.H0 < S.NH else np.full(5, np.nan)
                    z = s[L.G][v - t0] if v[0] >= t0 and v[-1] - t0 < len(s[L.G]) else np.full(5, np.nan)
                    k = np.isfinite(a) & np.isfinite(z) & (np.maximum(a, z) >= .3)
                    c = cell.setdefault((grid, l, b), [0, 0, 0., 0., set()])
                    c[0] += int(k.sum()); c[1] += int((abs(a - z)[k] <= .05 + 1e-9).sum()); c[2] += a[k].sum(); c[3] += z[k].sum()
                    if k.any():
                        c[4].add(d)
    print(f"\n## 1. Archive against live, hour for hour: {used} passes at 14-17Z, {min(day)} to {max(day)}; hand-over {min(seams)}-{max(seams)} h after 00Z of the pass day (median {np.median(seams):.0f})")
    print("| resorts | lead | valid block, h after 00Z of the pass day | wet hours / days | share equal within 0.05 mm | archive mm | live mm |\n" + "|---" * 7 + "|")
    rows = []
    for (g, l, b), c in sorted(cell.items()):
        if c[0]:
            rows.append(("on the HRDPS grid" if g else "off it", l, 6 * b, c[0], len(c[4]), c[1] / c[0], c[2], c[3]))
            print(f"| {rows[-1][0]} | {l} | +{6 * b}..+{6 * b + 6} | {c[0]} / {len(c[4])} | {c[1] / c[0]:.2f} | {c[2]:.0f} | {c[3]:.0f} |")
    for g in ("off it", "on the HRDPS grid"):
        print(f"best block, {g}: " + "; ".join("lead {} {:.2f} at +{}".format(l, *max((q[5], q[2]) for q in rows if q[0] == g and q[1] == l and q[3] >= 50)) for l in (1, 2, 3, 4) if any(q[0] == g and q[1] == l and q[3] >= 50 for q in rows)))
    with open(out / "which_model_blocks.csv", "w", newline="") as fh:
        w = csv.writer(fh); w.writerow(["resorts", "lead", "block_start_h", "wet_hours", "days", "share_equal", "archive_mm", "live_mm"]); w.writerows(rows)

    print("\n## 2. Resort totals at leads 2, 3, 4, same days")
    x = L.load(pairs)
    x["west"] |= True
    keep = []
    for s, n in L.WIN.items():
        t = []
        for r in np.unique(x["resort"]):
            m = x["resort"] == r
            i, j = L.same_days(x, s, 3, 2, m)
            p, q = L.same_days(x, s, 3, 4, m)
            if len(i) < 40 or len(p) < 40 or x[L.G][i].sum() < 20:
                continue
            g = x[L.G]
            t.append((r, g[j].sum(), g[i].sum(), g[q].sum(), np.log(g[i].sum() / g[j].sum()), np.log(g[p].sum() / g[q].sum()), np.corrcoef(g[i], g[j])[0, 1], np.corrcoef(g[p], g[q])[0, 1]))
        a = np.array([q[4:] for q in t])
        print(f"{n}: {len(t)} resorts; spread of ln(lead 3 / lead 2) {a[:, 0].std():.2f}, of ln(lead 3 / lead 4) {a[:, 1].std():.2f}; median daily correlation with lead 2 {np.median(a[:, 2]):.2f}, with lead 4 {np.median(a[:, 3]):.2f}")
        keep += [(n, *q) for q in t]
    print("This season, the 10 resorts where lead 3 and lead 2 differ most: resort, mm at leads 2 / 3 / 4")
    now = [q for q in keep if q[0] == "2026-27"]
    for q in sorted(now, key=lambda q: -abs(q[5]))[:10]:
        print(f"{q[1]}: {q[2]:.0f} / {q[3]:.0f} / {q[4]:.0f}")
    with open(out / "which_model_resorts.csv", "w", newline="") as fh:
        w = csv.writer(fh); w.writerow(["winter", "resort", "lead2_mm", "lead3_mm", "lead4_mm", "ln_3_2", "ln_3_4", "corr_3_2", "corr_3_4"]); w.writerows(keep)


if __name__ == "__main__":
    main(*sys.argv[1:])
