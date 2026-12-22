"""Do Open-Meteo Previous Runs and the live forecast feed agree on water at leads 1-7? (2026-12-22, read-only)

Public model rows only. Same resort, model and 6 h block, previous_dayN against the newest live fetch at least
24N - 6 h before the block starts (and no more than 24 h older than that cutoff). Missing is dropped, never zero.
Ratio = sum(Previous Runs water) / sum(live water). 90% range: bootstrap over valid dates.

VERDICT RULE, written before the first run:
  CONTROL holds if every model's ratio at leads 1-4, and ECMWF and GEM at 5-7, sits in 0.80-1.25. If not: UNREADABLE.
  PREVIOUS RUNS FAULT if control holds and GFS at each of leads 5, 6, 7 has its whole 90% range below 0.70.
  NO FEED DIFFERENCE if control holds and GFS at leads 5-7 pooled sits in 0.80-1.25.
  Anything else: UNCLEAR.

    python3 scripts/diag/gfs_lead57.py <previous-runs dir> <live dir>
"""
import sys
from pathlib import Path

import duckdb
import numpy as np

MODELS = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
LEADS = range(1, 8)
LO, HI, FAULT = 0.80, 1.25, 0.70


def load(con, prev_dir, live_dir):
    for name, d, src in (("prev", prev_dir, "open-meteo-previous-runs"), ("live", live_dir, "open-meteo-forecast")):
        files = sorted(str(p) for p in Path(d).rglob("*.parquet"))
        if not files:
            raise SystemExit(f"no parquet files for {src} under {d}")
        key = "period_label" if name == "prev" else "fetched_at"
        con.execute(f"""CREATE TABLE {name} AS SELECT resort_id, model, valid_start, period_label, fetched_at, value
          FROM read_parquet({files}, union_by_name=true)
          WHERE source = '{src}' AND variable = 'precip' AND value IS NOT NULL
          QUALIFY row_number() OVER (PARTITION BY resort_id, model, valid_start, {key} ORDER BY fetched_at DESC) = 1""")


def pairs(con):
    con.execute(f"""CREATE TABLE m AS
      WITH leads AS (SELECT unnest(range({LEADS.start}, {LEADS.stop})) AS n),
      p AS (SELECT resort_id, model, valid_start, CAST(regexp_extract(period_label, '(\\d+)$', 1) AS INTEGER) AS n, value AS pv
            FROM prev)
      SELECT p.resort_id, p.model, p.n, p.valid_start, p.pv, l.value AS lv
      FROM p JOIN leads USING (n)
      JOIN live l ON l.resort_id = p.resort_id AND l.model = p.model AND l.valid_start = p.valid_start
       AND l.fetched_at <= p.valid_start - to_hours(24 * p.n - 6)
       AND l.fetched_at >  p.valid_start - to_hours(24 * p.n + 18)
      QUALIFY row_number() OVER (PARTITION BY p.resort_id, p.model, p.n, p.valid_start ORDER BY l.fetched_at DESC) = 1""")


def ratio(con, model, leads, rng):
    rows = con.execute("""SELECT CAST(valid_start AS DATE) AS d, sum(pv), sum(lv), count(*),
        count(*) FILTER (WHERE pv >= 0.5), count(*) FILTER (WHERE lv >= 0.5)
        FROM m WHERE model = ? AND n IN (SELECT unnest(?)) GROUP BY 1 ORDER BY 1""", [model, list(leads)]).fetchall()
    if not rows:
        return None
    a = np.array([r[1:] for r in rows], float)
    if a[:, 1].sum() <= 0:
        return None
    idx = rng.integers(0, len(a), size=(2000, len(a)))
    boot = a[idx, 0].sum(1) / np.maximum(a[idx, 1].sum(1), 1e-9)
    return dict(r=a[:, 0].sum() / a[:, 1].sum(), lo=np.percentile(boot, 5), hi=np.percentile(boot, 95),
                blocks=int(a[:, 2].sum()), dates=len(a), wet_prev=int(a[:, 3].sum()), wet_live=int(a[:, 4].sum()),
                mm_prev=a[:, 0].sum(), mm_live=a[:, 1].sum())


def verdict(res, pooled):
    control = [res.get((m, n)) for m in MODELS for n in LEADS if not (m == "gfs_seamless" and n >= 5)]
    gfs = [res.get(("gfs_seamless", n)) for n in (5, 6, 7)]
    if any(x is None for x in control + gfs) or pooled is None:
        return "UNREADABLE (a cell has no data)"
    if not all(LO <= x["r"] <= HI for x in control):
        return "UNREADABLE (control failed)"
    if all(x["hi"] < FAULT for x in gfs):
        return "PREVIOUS RUNS FAULT"
    if LO <= pooled["r"] <= HI:
        return "NO FEED DIFFERENCE"
    return "UNCLEAR"


def main(prev_dir, live_dir):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    load(con, prev_dir, live_dir)
    pairs(con)
    rng = np.random.default_rng(20261222)
    res = {(m, n): ratio(con, m, [n], rng) for m in MODELS for n in LEADS}
    pooled = ratio(con, "gfs_seamless", [5, 6, 7], rng)
    span = con.execute("SELECT min(valid_start), max(valid_start), count(DISTINCT resort_id) FROM m").fetchone()
    print(f"## Previous Runs / live water, matched 6 h blocks\nValid {span[0]} to {span[1]}, {span[2]} resorts\n")
    print("| model | lead | ratio | 90% range | prev mm | live mm | blocks | dates | wet prev | wet live |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for (m, n), x in res.items():
        print(f"| {m} | {n} | " + ("no data |" if x is None else
              f"{x['r']:.2f} | {x['lo']:.2f}-{x['hi']:.2f} | {x['mm_prev']:.0f} | {x['mm_live']:.0f} | {x['blocks']} | "
              f"{x['dates']} | {x['wet_prev']} | {x['wet_live']} |"))
    if pooled:
        print(f"\nGFS leads 5-7 pooled: {pooled['r']:.2f} ({pooled['lo']:.2f}-{pooled['hi']:.2f})")

    # Second look: GFS against ECMWF inside each feed, same blocks. Shows which feed moves at lead 5.
    print("\n## GFS / ECMWF water, same resort-blocks\n| lead | live | Previous Runs (same blocks) |\n|---|---|---|")
    for n, l, p in con.execute("""SELECT g.n, sum(g.lv) / nullif(sum(e.lv), 0), sum(g.pv) / nullif(sum(e.pv), 0)
        FROM m g JOIN m e USING (resort_id, n, valid_start)
        WHERE g.model = 'gfs_seamless' AND e.model = 'ecmwf_ifs025' GROUP BY 1 ORDER BY 1""").fetchall():
        print(f"| {n} | {l:.2f} | {p:.2f} |")

    # Third look: Previous Runs alone, by winter, on blocks that have every lead 1-7 for that model.
    print("\n## Previous Runs alone: water relative to previous_day1, blocks with all leads\n| winter | model | "
          + " | ".join(f"d{n}" for n in LEADS) + " | blocks |\n|" + "---|" * 10)
    q = con.execute("""WITH p AS (SELECT resort_id, model, valid_start, value,
          CAST(regexp_extract(period_label, '(\\d+)$', 1) AS INTEGER) AS n,
          year(valid_start) - CASE WHEN month(valid_start) < 7 THEN 1 ELSE 0 END AS w FROM prev),
        full_blocks AS (SELECT resort_id, model, valid_start FROM p WHERE n BETWEEN 1 AND 7
          GROUP BY ALL HAVING count(DISTINCT n) = 7)
        SELECT w, model, n, sum(value), count(*) FROM p JOIN full_blocks USING (resort_id, model, valid_start)
        WHERE n BETWEEN 1 AND 7 GROUP BY ALL ORDER BY w, model, n""").fetchall()
    tab = {}
    for w, m, n, s, c in q:
        tab.setdefault((w, m), {})[n] = (s, c)
    for (w, m), v in tab.items():
        base = v[1][0] or float("nan")
        print(f"| {w} | {m} | " + " | ".join(f"{v[n][0] / base:.2f}" for n in LEADS) + f" | {v[1][1]} |")
    print(f"\nVERDICT: {verdict(res, pooled)}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
