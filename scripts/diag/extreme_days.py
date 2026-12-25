#!/usr/bin/env python3
"""Read-only replay: what to do with the water factors on very wet days at leads 5-7. Never merge. Public sources only.

    python3 scripts/diag/extreme_days.py <pairs.parquet> <archiveDir>

Written 2026-12-25 BEFORE the run. Known beforehand: run 51141812350 (a flat GFS factor of 1.2 at leads 5-7 brought volume from 1.19 to 0.99
and cost 0.008 CSI at 2.5 mm) and run 51531972662 (on 25 mm+ calls at leads 4-7, 0.79 of the shipped blend fell, 0.95 of the unfactored one).
Forecasts issued from 2026-12-25 on are not in the pairs yet, so the registered forward test is not touched.

ARMS (weights unchanged in all)
  v1     shipped.
  g4     GFS at leads 5-7 takes the SAME region's lead-4 factor (the last lead fitted on sound GFS rows).
  v1L    v1, but the correction only acts on the first 25 mm:  water = raw + (f - 1) * min(raw, 25), raw = the unfactored blend, f = blend / raw.
  g4L    g4 with that limit.
  one    factor 1.0.
  *cap   the arm, never above the highest of the 82 ensemble members (water, 00Z run of the same lead).
25 mm is the "big day" line of the earlier replay; it was not tuned here and no other value is tried.

WHAT IS FAIR WHERE. Past winters' GFS at leads 5-7 held about a third of its water, so g4 can only be judged on this season there; v1 there too
is only shown. L and cap are judged on lead 4 (sound in all winters; 2024-25 fitted the factors, so 2025-26 + this season) and on leads 5-7 this season.

RULE. g4 qualifies if, this season at leads 5-7, |ln volume| shrinks with its 90% range wholly on the good side, and neither the 10 nor the 20 mm CSI
change is wholly below 0. (A loss at 2.5 mm is expected, and is reported.)
L qualifies on top of g4 if on days where v1 or g4L says 25 mm or more (same days for both arms), |ln(fell / forecast)| shrinks at lead 4 (judged winters)
AND at leads 5-7 (this season) (point estimates in both, range wholly good in at least one), and neither 20 nor 40 mm CSI is wholly below 0 in either set.
cap qualifies if on the days it acts, the mean miss in mm is smaller with a range wholly on the good side, on 30 or more dates.
"""
import json
import sys
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import blend_vs_ens as B  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
BIG = 25.0
B.pooled = lambda arrs, qs=None: [_med(arrs), float(max(a.max() for a in arrs))]   # the "p75" slot carries the highest member


def _med(arrs):
    v = np.concatenate(arrs); w = np.concatenate([np.full(len(a), 1 / len(a)) for a in arrs]); o = np.argsort(v); v, w = v[o], w[o]
    return float(np.interp(.5, (np.cumsum(w) - w / 2) / w.sum(), v))


def factors(blend, g4):
    f, p = dict(blend["factors"]), dict(blend["pooled_factors"])
    if g4:
        for l in ("5", "6", "7"):
            p[f"gfs_seamless|{l}"] = p["gfs_seamless|4"]
            for k in list(f):
                m, lead, r = k.split("|")
                if m == "gfs_seamless" and lead == l:
                    f[k] = f.get(f"{m}|4|{r}", p["gfs_seamless|4"])
    return f, p


def load(con, pairs, blend):
    con.execute("CREATE TABLE w(lead INT, model VARCHAR, w DOUBLE)")
    con.executemany("INSERT INTO w VALUES (?,?,?)", [(int(l), m, v) for l, ws in blend["weights"].items() for m, v in ws.items()])
    for n, g in (("a", False), ("b", True)):
        f, p = factors(blend, g)
        con.execute(f"CREATE TABLE f{n}(model VARCHAR, lead INT, region VARCHAR, f DOUBLE)")
        con.executemany(f"INSERT INTO f{n} VALUES (?,?,?,?)", [(*k.split("|"), v) for k, v in f.items()])
        con.execute(f"CREATE TABLE p{n}(model VARCHAR, lead INT, f DOUBLE)")
        con.executemany(f"INSERT INTO p{n} VALUES (?,?,?)", [(*k.split("|"), v) for k, v in p.items()])
    con.execute(f"""CREATE TABLE west AS
      WITH d AS (SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date, lead_day AS lead, split,
                        any_value(fc_amount) AS fc, any_value(obs) AS obs FROM read_parquet('{pairs}')
                 WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid'
                   AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7 AND split IN ('train', 'test', 'live')
                   AND region <> 'Washington' AND local_date - CAST(lead_day AS INTEGER) <= DATE '2026-12-24' GROUP BY ALL)
      SELECT 'west' AS area, resort_id, any_value(region) AS region, local_date, any_value(split) AS split, lead,
             timezone(any_value(r.tz), CAST(local_date AS TIMESTAMP)) AS ws, timezone(any_value(r.tz), CAST(local_date AS TIMESTAMP) + INTERVAL 1 DAY) AS we,
             any_value(obs) AS obs, sum(w.w * fc) / sum(w.w) AS one,
             sum(w.w * fc * coalesce(fa.f, pa.f, 1)) / sum(w.w) AS v1, sum(w.w * fc * coalesce(fb.f, pb.f, 1)) / sum(w.w) AS g4
      FROM d JOIN w USING (lead, model) JOIN rz r USING (resort_id) LEFT JOIN fa USING (model, lead, region) LEFT JOIN pa USING (model, lead)
        LEFT JOIN fb USING (model, lead, region) LEFT JOIN pb USING (model, lead)
      GROUP BY resort_id, local_date, lead HAVING count(*) = 3""")
    con.execute("CREATE TABLE wins AS SELECT row_number() OVER () AS wid, * FROM (SELECT DISTINCT resort_id, ws, we FROM west)")


def limit(x, raw):
    return np.where(raw > BIG, raw + (x / np.maximum(raw, 1e-9) - 1) * BIG, x)


def fmt(r):
    return "-" if r is None else f"{r[0]:+.3f} to {r[1]:+.3f}"


off = lambda f, o: np.abs(np.log(f / o))  # noqa: E731


def table(d, arms, title, base="v1"):
    n, nd = len(d["obs"]), len(np.unique(d["local_date"]))
    print(f"\n### {title}: {n} rows, {nd} dates, {len(np.unique(d['resort_id']))} resorts")
    if n < 50:
        print("too few"); return
    b, o = B.Boot(d["local_date"]), d["obs"]
    print("| arm | volume | change in abs ln volume (90%) | mean abs miss mm (change, 90%) | " + " | ".join(f"events {t:g}: POD FAR CSI bias, CSI change (90%)" for t in (2.5, 10., 20., 40.)) + " |")
    print("|" + "---|" * 8)
    one = np.ones(n)
    for a in arms:
        x = d[a]
        ch = "-" if a == base else f"{off(x.sum(), o.sum()) - off(d[base].sum(), o.sum()):+.3f} ({fmt(b.rng(lambda f, g, q: off(f, q) - off(g, q), x, d[base], o))})"
        mi, mb = abs(x - o), abs(d[base] - o)
        ms = f"{mi.mean():.2f} ({mi.mean() - mb.mean():+.2f}; {fmt(b.rng(lambda f, g, q: (f - g) / q, mi, mb, one))})"
        cells = []
        for t in (2.5, 10., 20., 40.):
            e, f, g = o >= t, x >= t, d[base] >= t
            h, ne, nf = (f & e).sum(), max(e.sum(), 1), f.sum()
            c = "" if a == base else f", {B.csi(h, nf, ne) - B.csi((g & e).sum(), g.sum(), ne):+.3f} ({fmt(b.rng(lambda hf, ff, hg, fg, q: B.csi(hf, ff, q) - B.csi(hg, fg, q), f & e, f, g & e, g, e))})"
            cells.append(f"{e.sum()}: {h / ne:.2f} {1 - h / max(nf, 1):.2f} {B.csi(h, nf, ne):.3f} {nf / ne:.2f}{c}")
        print(f"| {a} | {x.sum() / o.sum():.2f} | {ch} | {ms} | " + " | ".join(cells) + " |")


def big(d, arms, title, pick=("v1", "g4L")):
    m0 = np.zeros(len(d["obs"]), bool)
    for p in pick:
        m0 |= d[p] >= BIG
    print(f"\n### {title}: days {' or '.join(pick)} says {BIG:g} mm or more")
    print("| v1 mm | rows | dates | fell mm | fell / arm (90%): " + ", ".join(arms) + " | change in abs ln ratio against v1 (90%) |\n|---|---|---|---|---|---|")
    for lo, hi in ((0, 1e9), (0, 50), (50, 1e9), (75, 1e9)):
        x = B.sub(d, m0 & (d["v1"] >= lo) & (d["v1"] < hi))
        if len(x["obs"]) < 5:
            print(f"| {lo}-{hi:g} | {len(x['obs'])} |"); continue
        b, o = B.Boot(x["local_date"]), x["obs"]
        r = "; ".join(f"{a} {o.sum() / x[a].sum():.2f} ({fmt(b.rng(lambda p, q: p / q, o, x[a]))})" for a in arms)
        c = "; ".join(f"{a} {off(x[a].sum(), o.sum()) - off(x['v1'].sum(), o.sum()):+.3f} ({fmt(b.rng(lambda f, g, q: off(f, q) - off(g, q), x[a], x['v1'], o))})" for a in arms if a != "v1")
        print(f"| {lo}-{hi:g} | {len(o)} | {len(np.unique(x['local_date']))} | {o.mean():.1f} | {r} | {c} |")


def main(pairs, archive):
    blend = json.loads((ROOT / "public/blend.json").read_text())
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)")
    con.executemany("INSERT INTO rz VALUES (?,?)", [(r["id"], r["tz"]) for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]])
    load(con, pairs, blend)
    ens = B.load_ens(con, Path(archive))
    c = con.execute("SELECT resort_id, region, local_date, split, lead, obs, one, v1, g4, wid FROM west JOIN wins USING (resort_id, ws, we)").fetchnumpy()
    d = {k: np.ma.filled(v, np.nan) if v.dtype.kind == "f" else np.asarray(v) for k, v in c.items()}
    e = np.array([ens.get((w, l), (np.nan,) * 6) for w, l in zip(d["wid"].tolist(), d["lead"].tolist())])
    d["med"], d["top"] = e[:, 0], e[:, 2]
    d["v1L"], d["g4L"] = limit(d["v1"], d["one"]), limit(d["g4"], d["one"])
    for a in ("v1", "g4", "g4L"):
        d[a + "cap"] = np.where(np.isfinite(d["top"]), np.minimum(d[a], d["top"]), d[a])
    judged, live, lead = np.isin(d["split"], ["test", "live"]), d["split"] == "live", d["lead"]
    print("latest valid day", d["local_date"].max())
    arms = ("v1", "g4", "v1L", "g4L", "one", "v1cap", "g4cap", "g4Lcap")
    sets = [("this season, leads 5-7 (GFS sound)", live & (lead >= 5)), ("judged winters, lead 4", judged & (lead == 4)), ("this season, leads 4-7", live & (lead >= 4)),
            ("judged winters, leads 1-3", judged & (lead <= 3)), ("2024-25 lead 4 (fitted here)", (d["split"] == "train") & (lead == 4)),
            ("2025-26 leads 5-7 (GFS short: g4 unfair)", (d["split"] == "test") & (lead >= 5))]
    for t, m in sets:
        x = B.sub(d, m); table(x, arms, t); big(x, arms, t)
    for g in ("California", "Utah"):
        x = B.sub(d, live & (lead >= 5) & (d["region"] == g)); table(x, arms, f"this season, leads 5-7, {g}"); big(x, arms, f"this season, leads 5-7, {g}")
        x = B.sub(d, judged & (lead == 4) & (d["region"] == g)); table(x, arms, f"judged winters, lead 4, {g}"); big(x, arms, f"judged winters, lead 4, {g}")
    print("\n## Days the shipped blend is above every member")
    for t, m in (("judged, lead 4", judged & (lead == 4)), ("this season, leads 5-7", live & (lead >= 5)), ("judged, leads 4-7", judged & (lead >= 4)), ("judged, leads 1-3", judged & (lead <= 3))):
        for lo in (0.0, 10.0, 25.0):
            x = B.sub(d, m & (d["v1"] > d["top"]) & (d["v1"] >= lo))
            if len(x["obs"]) < 5:
                print(t, lo, "rows", len(x["obs"])); continue
            b, o = B.Boot(x["local_date"]), x["obs"]
            diff = abs(x["top"] - o) - abs(x["v1"] - o)
            print(f"{t}, blend >= {lo:g}: {len(o)} rows, {len(np.unique(x['local_date']))} dates; blend {x['v1'].mean():.1f}, top member {x['top'].mean():.1f}, fell {o.mean():.1f}; fell/blend "
                  f"{o.sum() / x['v1'].sum():.2f} ({fmt(b.rng(lambda p, q: p / q, o, x['v1']))}); fell above top {(o > x['top']).mean():.0%}, reached blend {(o >= x['v1']).mean():.0%}; "
                  f"miss with cap minus without {diff.mean():+.2f} mm ({fmt(b.rng(lambda p, q: p / q, diff, np.ones(len(o))))})")
    m = np.isfinite(d["obs"]) & (d["region"] == "California")
    top = np.argsort(-np.where(m, d["obs"], 0))
    seen = []
    for i in top:
        k = (d["resort_id"][i], str(d["local_date"][i])[:10])
        if k not in seen:
            seen.append(k); print("largest California day measured:", *k, round(float(d["obs"][i]), 1), "mm")
        if len(seen) >= 12: break


if __name__ == "__main__":
    main(*sys.argv[1:])
