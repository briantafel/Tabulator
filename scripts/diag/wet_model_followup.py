#!/usr/bin/env python3
"""Read-only follow-up to wet_model_record.py (same rows and definitions). Written after its first run (52136420774) showed GEM's largest values at lead 2 and at
Grand Targhee, so parts 1 to 4 are descriptive, not a test. Never merge.
    python3 scripts/diag/wet_model_followup.py <pairs.parquet> <previous-runs archive dir>"""
import sys
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import wet_model_record as W  # noqa: E402

G, E, F = W.M


def main(pairs, arch):
    x = W.load(pairs)
    ok, use = np.isfinite(x["swe"]), np.isin(x["split"], ["train", "test", "live"])
    ca = x["region"] == "California"
    print("\n## 1. GEM volume said / swe by resort and lead 1-7 (then ECMWF and GFS at leads 1-4)")
    for r in np.unique(x["resort"]):
        c = {m: [x["raw_" + m][k].sum() / x["swe"][k].sum() for l in range(1, 8) for k in [ok & use & (x["resort"] == r) & (x["lead"] == l)]] for m in W.M}
        print(f"{r:24s} GEM " + " ".join(f"{v:.2f}" for v in c[G]) + " | ECMWF " + " ".join(f"{v:.2f}" for v in c[E][:4]) + " | GFS " + " ".join(f"{v:.2f}" for v in c[F][:4]))
    print("\n## 2. West without Grand Targhee")
    nt = x["resort"] != "grand-targhee"
    for lb, m in (("leads 1-3", x["lead"] <= 3), ("lead 1 and 3", np.isin(x["lead"], [1, 3])), ("lead 2", x["lead"] == 2), ("leads 4-7 sound rows", (x["lead"] >= 4) & x["sound"])):
        y = W.sub(x, use & nt & m)
        W.record(y, f"West without Grand Targhee, {lb}, 3 winters", "raw"); W.outliers(y, f"West without Grand Targhee, {lb}, 3 winters", "raw")
    print("\n## 3. Paired CSI and fell/said differences against GEM, raw, 3 winters, same rows (90%)")
    for sc, mk in (("West", nt | ~nt), ("West without Grand Targhee", nt), ("California", ca)):
        for lb, m in (("leads 1-3", x["lead"] <= 3), ("lead 4", x["lead"] == 4)):
            for truth in ("swe", "gauge"):
                y = W.sub(x, use & mk & m & np.isfinite(x[truth]))
                for t in (40., 60.):
                    e, g = y[truth] >= t, y["raw_" + G] >= t
                    for o in (E, F):
                        f = y["raw_" + o] >= t
                        a, b = W.csi((e & f).sum(), f.sum(), e.sum()), W.csi((e & g).sum(), g.sum(), e.sum())
                        rf, rg = y[truth][f].sum() / y["raw_" + o][f].sum(), y[truth][g].sum() / y["raw_" + G][g].sum()
                        print(f"{sc}, {lb}, {truth}, {t:g} mm, {W.N[o]} minus GEM: CSI {a - b:+.3f} ({W.boot(y['date'], lambda hf, ff, hg, fg, q: W.csi(hf, ff, q) - W.csi(hg, fg, q), e & f, f, e & g, g, e)}); "
                              f"fell/said {rf - rg:+.2f} ({W.boot(y['date'], lambda p, q, r, s: p / q - r / s, y[truth] * f, y['raw_' + o] * f, y[truth] * g, y['raw_' + G] * g)})")
    print("\n## 4. California resort-days where GEM said 80+ (raw, leads 1-7): GEM / ECMWF / GFS / swe / gauge")
    k = use & ca & (x["raw_" + G] >= 80)
    for i in np.lexsort((x["resort"][k], x["lead"][k], x["date"][k])):
        y = {n: v[k][i] for n, v in x.items()}
        print(f"{y['date']} lead {y['lead']} {y['resort']}: {y['raw_' + G]:.0f} / {y['raw_' + E]:.0f} / {y['raw_' + F]:.0f} / {y['swe']:.0f} / {y['gauge']:.0f}")
    print("\n## 5. GEM six-hour blocks (UTC) by lead: mean mm per block, whole archive, Oct to Apr")
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    files = [str(p) for p in Path(arch).rglob("*.parquet")]
    con.execute("CREATE TABLE b AS SELECT DISTINCT ON (resort_id, model, period_label, valid_start, valid_end) resort_id, model, period_label AS lead, valid_start, valid_end, value FROM read_parquet(?, union_by_name = true, hive_partitioning = false) "
                "WHERE variable = 'precip' AND value IS NOT NULL AND coalesce(tier, 'mid') = 'mid' AND month(valid_start) NOT BETWEEN 5 AND 9 ORDER BY resort_id, model, period_label, valid_start, valid_end, fetched_at DESC", [files])
    print("models", con.execute("SELECT DISTINCT model FROM b").fetchall(), "block hours", con.execute("SELECT datediff('hour', valid_start, valid_end) h, count(*) FROM b GROUP BY 1").fetchall())
    for r in ("grand-targhee", "bear-valley", "palisades", "ALL"):
        for m in (G, E):
            t = {(l, h): v for l, h, v in con.execute("SELECT lead, hour(valid_start), avg(value) FROM b WHERE model = ? AND (? = 'ALL' OR resort_id = ?) GROUP BY ALL", [m, r, r]).fetchall()}
            for l in sorted({a for a, _ in t}):
                print(r, W.N[m], l, " ".join(f"{h:02d}Z {t[(l, h)]:.2f}" for a, h in sorted(t) if a == l))
    print("\n## 6. Blocks on GEM's largest days")
    for r, d in (("grand-targhee", "2025-12-19"), ("grand-targhee", "2026-03-14"), ("grand-targhee", "2026-12-19"), ("bear-valley", "2025-12-21"), ("bear-valley", "2025-02-01"), ("bear-valley", "2026-02-24"), ("palisades", "2025-02-02")):
        for m in W.M:
            for l in range(0, 6):
                v = con.execute("SELECT valid_start, value FROM b WHERE resort_id = ? AND model = ? AND lead = ? AND valid_start >= CAST(? AS TIMESTAMP) AND valid_start < CAST(? AS TIMESTAMP) + INTERVAL 36 HOUR ORDER BY 1", [r, m, f"previous_day{l}", d, d]).fetchall()
                print(r, d, W.N[m], "lead", l, " ".join(f"{a:%d/%H}={b:.1f}" for a, b in v))


if __name__ == "__main__":
    main(*sys.argv[1:])
