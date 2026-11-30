#!/usr/bin/env python3
"""Per-mountain signal check (read-only; public sources only; prints only). Brian 2026-11-29: "Shouldn't we analyze
by mountain rather than region? Crested Butte ... doesn't generally receive snow like Aspen."

    python3 scripts/model/resort_signal.py <pairs.parquet> <public/blend.json>

Starts from the shipped blend-v1 (region factors) on strict mid-tier SNOTEL/BC liquid pairs, Washington excluded.
For each resort and winter: relative factor = (sum obs / sum blend at that resort) / (same for its whole region),
i.e. how much wetter or drier the mountain is than its region's correction assumes. Three questions:

  1. Is the spread real?    90% weekly-block bootstrap range of each resort's relative factor; how many exclude 1.
  2. Does it persist?       correlation of log relative factor 2024-25 vs 2025-26 across resorts (the real test:
                            noise does not repeat across winters, terrain does). Same for wet-day frequency bias.
  3. Would it help?         leave-one-winter-out: fit a shrunk per-resort multiplier on one winter, apply it to the
                            other, compare CSI at 2.5 / 10 mm and per-resort volume error against v1, with a
                            weekly-block bootstrap range of the CSI difference.
Leads 1-7 pooled to fit (7x the data per factor); scored at leads 1-3 and 4-7.
"""
from __future__ import annotations

import json
import sys

import duckdb
import numpy as np

N_BOOT = 1000
SEED = 7
MIN_WET = 15           # resort-days with obs >= 1 mm per winter before a resort is in the persistence test
SHRINKS = (10, 40)     # n_wet/(n_wet+K) shrink toward 1 (= the region value)
THR = (2.5, 10.0)


def main(pairs: str, blend_path: str) -> None:
    bj = json.load(open(blend_path))
    con = duckdb.connect()
    con.execute(f"""CREATE TABLE d AS SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date,
      lead_day AS lead, split, fc_amount AS fc, obs FROM read_parquet('{pairs}')
      WHERE source_label LIKE 'open-meteo-previous-runs:%' AND space = 'liquid' AND pair_quality = 'strict'
        AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7
        AND split IN ('train', 'test', 'live') AND region <> 'Washington'""")
    con.execute("CREATE TABLE fac(model VARCHAR, lead INT, region VARCHAR, f DOUBLE)")
    con.executemany("INSERT INTO fac VALUES (?,?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), k.split('|')[2], v)
                                                        for k, v in bj["factors"].items()])
    con.execute("CREATE TABLE pool(model VARCHAR, lead INT, f DOUBLE)")
    con.executemany("INSERT INTO pool VALUES (?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), v) for k, v in bj["pooled_factors"].items()])
    con.execute("CREATE TABLE w(lead INT, model VARCHAR, w DOUBLE)")
    con.executemany("INSERT INTO w VALUES (?,?,?)", [(int(l), m, v) for l, ws in bj["weights"].items() for m, v in ws.items()])
    b = con.execute("""SELECT resort_id, region, local_date, lead, split, any_value(obs) obs,
      sum(w.w * d.fc * coalesce(fac.f, pool.f, 1.0)) / sum(w.w) AS bl
      FROM d JOIN w USING (lead, model) LEFT JOIN fac USING (model, lead, region) LEFT JOIN pool USING (model, lead)
      GROUP BY ALL""").df()
    b["week"] = (b["local_date"] - b["local_date"].min()).dt.days // 7
    print(f"rows: {len(b)} resort-day-leads; by winter {b.groupby('split').size().to_dict()}")
    rng = np.random.default_rng(SEED)

    # ---------- 1. relative factor per resort per winter, with bootstrap range
    rel = {}   # (split, resort) -> (rel, lo, hi, wet_days, region)
    for split, g in b.groupby("split"):
        weeks = np.sort(g["week"].unique())
        wi = {w: i for i, w in enumerate(weeks)}
        W = np.zeros((N_BOOT, len(weeks)))
        for r in range(N_BOOT):
            W[r] = np.bincount(rng.integers(0, len(weeks), len(weeks)), minlength=len(weeks))
        for region, gr in g.groupby("region"):
            def sums(x):
                so = np.bincount(x["week"].map(wi), x["obs"], len(weeks))
                sb = np.bincount(x["week"].map(wi), x["bl"], len(weeks))
                return so, sb
            rso, rsb = sums(gr)
            reg_ratio = rso.sum() / max(rsb.sum(), 1e-9)
            reg_boot = (W @ rso) / np.maximum(W @ rsb, 1e-9)
            for resort, gx in gr.groupby("resort_id"):
                so, sb = sums(gx)
                if sb.sum() <= 0:
                    continue
                wet = int(gx.loc[(gx["lead"] == 1) & (gx["obs"] >= 1.0), "local_date"].nunique())
                boot = ((W @ so) / np.maximum(W @ sb, 1e-9)) / reg_boot
                rel[(split, resort)] = (so.sum() / sb.sum() / reg_ratio, float(np.nanpercentile(boot, 5)),
                                        float(np.nanpercentile(boot, 95)), wet, region)

    resorts = sorted({k[1] for k in rel}, key=lambda r: (next(v[4] for k, v in rel.items() if k[1] == r), r))
    print("\n1. Relative factor (obs/blend at the resort vs its region; 1.00 = the region's correction fits; "
          ">1 = mountain gets more than v1 says). 90% weekly-block range in [ ]; wet = lead-1 days with obs >= 1 mm")
    print(f"{'region':11} {'resort':26} " + "  ".join(f"{s:>24}" for s in ("train 2024-25", "test 2025-26", "live 2026-27")))
    excl = {s: [0, 0] for s in ("train", "test", "live")}
    for r in resorts:
        region = next(v[4] for k, v in rel.items() if k[1] == r)
        cells = []
        for s in ("train", "test", "live"):
            v = rel.get((s, r))
            if not v:
                cells.append(f"{'-':>24}")
                continue
            f, lo, hi, wet, _ = v
            star = "*" if (lo > 1 or hi < 1) else " "
            if wet >= MIN_WET:
                excl[s][1] += 1
                excl[s][0] += star == "*"
            cells.append(f"{f:5.2f} [{lo:4.2f}-{hi:4.2f}]{star} n{wet:<3d}")
        print(f"{region:11} {r:26} " + "  ".join(cells))
    for s, (k, n) in excl.items():
        print(f"  {s}: {k} of {n} resorts with >= {MIN_WET} wet days have a range excluding 1 (by chance ~{0.1 * n:.0f})")

    # ---------- 2. persistence across winters
    def persist(a, c, key_fn, label):
        xs, ys, names = [], [], []
        for r in resorts:
            va, vc = key_fn(a, r), key_fn(c, r)
            if va is None or vc is None:
                continue
            xs.append(va); ys.append(vc); names.append(r)
        if len(xs) < 5:
            print(f"  {label} {a} vs {c}: only {len(xs)} resorts, skip")
            return
        x, y = np.log(xs), np.log(ys)
        pear = float(np.corrcoef(x, y)[0, 1])
        rk = lambda z: np.argsort(np.argsort(z))
        spear = float(np.corrcoef(rk(x), rk(y))[0, 1])
        boots = []
        for _ in range(N_BOOT):
            i = rng.integers(0, len(x), len(x))
            if np.std(x[i]) > 0 and np.std(y[i]) > 0:
                boots.append(np.corrcoef(x[i], y[i])[0, 1])
        slope = float(np.polyfit(x, y, 1)[0])
        print(f"  {label} {a} vs {c}: {len(x)} resorts, Pearson {pear:+.2f} (90% {np.percentile(boots, 5):+.2f} to "
              f"{np.percentile(boots, 95):+.2f}), Spearman {spear:+.2f}, slope {slope:+.2f} (1 = fully persistent, 0 = noise)")

    vol = lambda s, r: (rel[(s, r)][0] if (s, r) in rel and rel[(s, r)][3] >= MIN_WET else None)
    fb = {}
    for (split, resort), g in b[b["lead"] <= 3].groupby(["split", "resort_id"]):
        o = (g["obs"] >= 2.5).sum()
        if o >= MIN_WET:
            fb[(split, resort)] = ((g["bl"] >= 2.5).sum() + 0.5) / (o + 0.5)
    # frequency bias relative to the region's
    regfb = {}
    for (split, region), g in b[b["lead"] <= 3].groupby(["split", "region"]):
        regfb[(split, region)] = ((g["bl"] >= 2.5).sum() + 0.5) / ((g["obs"] >= 2.5).sum() + 0.5)
    region_of = {r: next(v[4] for k, v in rel.items() if k[1] == r) for r in resorts}
    fbr = lambda s, r: (fb[(s, r)] / regfb[(s, region_of[r])] if (s, r) in fb else None)
    print("\n2. Persistence across winters (does a mountain that was wetter than its region stay wetter?)")
    persist("train", "test", vol, "volume factor   ")
    persist("test", "live", vol, "volume factor   ")
    persist("train", "test", fbr, "wet-day freq bias (2.5 mm, leads 1-3)")

    # ---------- 3. leave-one-winter-out gain
    print("\n3. Leave-one-winter-out: per-resort multiplier fit on one winter (leads 1-7), applied to the other")
    for fit_s, app_s in (("train", "test"), ("test", "train"), ("test", "live")):
        for K in SHRINKS:
            mult = {}
            for r in resorts:
                v = rel.get((fit_s, r))
                if v:
                    wgt = v[3] / (v[3] + K)
                    mult[r] = float(np.clip(1 + wgt * (v[0] - 1), 0.5, 2.0))
            a = b[b["split"] == app_s].copy()
            a["bl2"] = a["bl"] * a["resort_id"].map(mult).fillna(1.0)
            for lo, hi in ((1, 3), (4, 7)):
                x = a[(a["lead"] >= lo) & (a["lead"] <= hi)]
                weeks = np.sort(x["week"].unique()); wi = x["week"].map({w: i for i, w in enumerate(weeks)}).to_numpy()
                idx = rng.integers(0, len(weeks), (N_BOOT, len(weeks)))
                Wb = np.stack([np.bincount(row, minlength=len(weeks)) for row in idx])
                out = f"  fit {fit_s:5} -> {app_s:5} K={K:<3} leads {lo}-{hi}:"
                for t in THR:
                    o = x["obs"].to_numpy() >= t
                    res = []
                    for col in ("bl", "bl2"):
                        f = x[col].to_numpy() >= t
                        h = np.bincount(wi, f & o, len(weeks)); fa = np.bincount(wi, f & ~o, len(weeks)); mi = np.bincount(wi, ~f & o, len(weeks))
                        res.append((h.sum() / max(h.sum() + fa.sum() + mi.sum(), 1),
                                    (Wb @ h) / np.maximum(Wb @ (h + fa + mi), 1)))
                    dd = res[1][1] - res[0][1]
                    out += f" CSI{t:g} {res[0][0]:.3f}->{res[1][0]:.3f} ({res[1][0]-res[0][0]:+.3f}, 90% {np.percentile(dd,5):+.3f} to {np.percentile(dd,95):+.3f});"
                # per-resort volume error: median |log(sum fc / sum obs)| over resorts
                ve = []
                for col in ("bl", "bl2"):
                    g = x.groupby("resort_id").agg(so=("obs", "sum"), sb=(col, "sum"))
                    g = g[g["so"] > 20]
                    ve.append(float(np.median(np.abs(np.log(g["sb"] / g["so"])))))
                out += f" per-resort volume error (median |log|) {ve[0]:.3f}->{ve[1]:.3f}"
                print(out)

    # ---------- named check
    print("\nNamed check (Brian): Crested Butte vs Aspen/Snowmass")
    for r in resorts:
        if any(s in r for s in ("crested", "aspen", "snowmass", "highlands")):
            print("  " + r + ": " + ", ".join(f"{s} {rel[(s, r)][0]:.2f} [{rel[(s, r)][1]:.2f}-{rel[(s, r)][2]:.2f}] n{rel[(s, r)][3]}"
                                              for s in ("train", "test", "live") if (s, r) in rel))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2])
