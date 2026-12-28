#!/usr/bin/env python3
"""Read-only: observed new snow per water on very wet days, and the largest 5-day station gains. Never merge. Public sources only.
    python3 scripts/diag/wet_ratio.py <pairs.parquet> <wpairs.parquet> <archiveDir>

RULE, written 2026-12-28 and pushed BEFORE the run (the only run that fits anything).
Question: does snow fall denser than slr-v3 says when our water is large? One formula, one free number:
    ratio = slr-v3(T) x (max(F, 10) / 10) ^ -k        F = our water for the day, mm; T as in slr-v3
Rows: CoCoRaHS boards, same 24 h window for snow and water, paired as in slr.py (one row per station, window and lead 1-3; a station shared by several
resorts counts once), water >= 2.5 mm, snow > 0, T at the station <= 0 C, ratio 1-50.
k is found on winter 2024-25 ONLY: the value in [0, 0.7] where total snow = total (observed water x formula ratio) over rows with F >= 25 mm.
F is our forecast water (blend-v1, factors on), not the measured water: measured water is the divisor of the observed ratio, so binning on it makes wet days
look dense by itself. The measured-water table is printed for the count, not used for the fit.
Fit set: the first of (California + Nevada), (Sierra & Cascades), (all western US) with 30+ board-days and 12+ storms at F >= 25 mm in 2024-25
(a storm = dates no more than 2 days apart). None: no formula is frozen. Also none if the 90% low end of k (7-day date blocks) is 0.
2025-26 is printed as a check on seen data. It cannot change k.
"""
import json
import sys
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
SETS = (("California + Nevada", ("California", "Nevada")), ("Sierra & Cascades", ("California", "Nevada", "Oregon", "Washington")),
        ("West US", ("California", "Nevada", "Oregon", "Washington", "Utah", "Colorado", "New Mexico", "Wyoming", "Montana", "Idaho")))
WIN = {"train": "2024-25", "test": "2025-26", "live": "2026-27"}
pairs, wpairs, arch = sys.argv[1:4]
blend, slr = (json.loads((ROOT / f"public/{n}.json").read_text()) for n in ("blend", "slr"))
con = duckdb.connect(); con.execute("SET TimeZone='UTC'")
con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)")
con.executemany("INSERT INTO rz VALUES (?,?)", [(r["id"], r["tz"]) for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]])


def storms(d):
    d = np.unique(d)
    return 0 if not len(d) else int((np.diff(d).astype(int) > 2).sum() + 1)


def load():
    r = con.execute(f"""
      WITH o AS (SELECT DISTINCT resort_id, region, station_id, elev_class, coalesce(delev_mid, 0) dz, ws, we, split, space, obs FROM read_parquet('{wpairs}') WHERE truth_source = 'cocorahs'),
      b AS (SELECT l.*, s.obs AS snow, CAST(timezone(z.tz, l.ws + (l.we - l.ws) / 2) AS DATE) AS d FROM o l JOIN o s ON s.space = 'snow' AND l.space = 'liquid' AND s.resort_id = l.resort_id
              AND s.station_id = l.station_id AND s.ws = l.ws AND s.we = l.we JOIN rz z ON z.resort_id = l.resort_id),
      f AS (SELECT DISTINCT resort_id, station_id, ws, we, split_part(source_label, ':', 2) AS model, source_label, issue_key, lead_day AS lead, fc FROM read_parquet('{wpairs}')
            WHERE truth_source = 'cocorahs' AND space = 'liquid' AND source = 'open-meteo-previous-runs' AND NOT paid AND lead_day BETWEEN 1 AND 3),
      t AS (SELECT resort_id, source_label, issue_key, local_date AS d, avg(fc_temp_c) AS t FROM read_parquet('{pairs}')
            WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND tier = 'mid' AND fc_temp_c IS NOT NULL GROUP BY ALL)
      SELECT b.resort_id, b.region, b.station_id, b.elev_class, b.dz, b.we, b.d, b.split, b.obs, b.snow, f.lead, f.model, f.fc, t.t
      FROM b JOIN f USING (resort_id, station_id, ws, we) JOIN t ON t.resort_id = b.resort_id AND t.source_label = f.source_label AND t.issue_key = f.issue_key AND t.d = b.d""").fetchall()
    g = {}
    for rid, reg, st, cl, dz, we, d, sp, w, s, l, m, fc, t in r:
        g.setdefault((st, we, int(l), rid), (reg, cl, dz, d, sp, w, s, {}))[7][m] = (fc, t)
    out, seen = [], set()
    for (st, we, l, rid), (reg, cl, dz, d, sp, w, s, ms) in sorted(g.items()):
        ww = blend["weights"][str(l)]
        if set(ms) != set(ww) or (st, we, l) in seen:
            continue
        seen.add((st, we, l))
        fac = {m: blend["factors"].get(f"{m}|{l}|{reg}", blend["pooled_factors"].get(f"{m}|{l}", 1.0)) for m in ww}
        F = sum(ww[m] * ms[m][0] * fac[m] for m in ww) / sum(ww.values())
        T = np.mean([v[1] for v in ms.values()]) - 0.0065 * dz
        out.append((st, reg, cl, d, sp, l, w, s, F, T))
    c = list(zip(*out))
    x = {k: np.array(v) for k, v in zip(("st", "reg", "cl", "d", "sp", "lead", "w", "s", "F", "T"), c)}
    x["d"] = x["d"].astype("datetime64[D]")
    e = {r: slr["regions"][slr["region_of"][i]] if slr["regions"].get(slr["region_of"].get(i), {}).get("promoted") else slr for i, r in
         ((r["id"], r["region"]) for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"])}
    x["line"] = np.array([np.clip(e[r]["a"] + e[r]["b"] * t, *slr["clamp"]) for r, t in zip(x["reg"], x["T"])])
    return x


sub = lambda x, m: {k: v[m] for k, v in x.items()}  # noqa: E731
bd = lambda x: len(set(zip(x["st"], x["d"].astype(str))))  # noqa: E731


def solve(s, w, line, F):
    lo, hi = 0.0, 0.7
    f = lambda k: (w * line / 10 * (np.maximum(F, 10) / 10) ** -k).sum() - s.sum()  # noqa: E731
    if f(0) <= 0: return 0.0
    if f(hi) >= 0: return hi
    for _ in range(40):
        m = (lo + hi) / 2
        lo, hi = (m, hi) if f(m) > 0 else (lo, m)
    return lo


def krange(x):
    _, inv = np.unique(x["d"].astype(int) // 7, return_inverse=True)
    n, rng, ks = inv.max() + 1, np.random.default_rng(20261228), []
    rows = [np.flatnonzero(inv == i) for i in range(n)]
    for _ in range(1000):
        i = np.concatenate([rows[j] for j in rng.integers(0, n, n)])
        ks.append(solve(x["s"][i], x["w"][i], x["line"][i], x["F"][i]))
    return np.percentile(ks, [5, 95])


def tab(x, key, edges, name):
    print(f"| {name} | rows | board-days | storms | stations | sum ratio | median ratio | slr-v3 (water-weighted) | observed / slr-v3 | mean T |\n|" + "---|" * 10)
    for a, b in zip(edges[:-1], edges[1:]):
        y = sub(x, (x[key] >= a) & (x[key] < b))
        if not len(y["w"]):
            print(f"| {a:g} to {b:g} | 0 |"); continue
        W = y["w"].sum(); r = 10 * y["s"].sum() / W; q = (y["w"] * y["line"]).sum() / W
        print(f"| {a:g} to {b:g} | {len(y['w'])} | {bd(y)} | {storms(y['d'])} | {len(set(y['st']))} | {r:.1f} | {np.median(10 * y['s'] / y['w']):.1f} | {q:.1f} | {r / q:.2f} | {y['T'].mean():.1f} |")


def boards():
    x = load()
    print("rows", len(x["w"]), "latest board", x["d"].max())
    print("\n## Board-days by measured water, all temperatures (snow reported, zero included)")
    print("| set | winter | 25 mm+ (storms) | 50 mm+ (storms) | of those T <= 0 and snow: 25 mm+ | 50 mm+ |\n|---|---|---|---|---|---|")
    ok = (x["w"] >= 2.5) & (x["s"] > 0) & (x["T"] <= 0)
    with np.errstate(all="ignore"):
        ok &= (10 * x["s"] / x["w"] >= 1) & (10 * x["s"] / x["w"] <= 50)
    for n, regs in SETS:
        for sp, wn in WIN.items():
            m = np.isin(x["reg"], regs) & (x["sp"] == sp)
            c = [sub(x, m & k & (x["w"] >= t)) for k in (np.ones(len(ok), bool), ok) for t in (25, 50)]
            print(f"| {n} | {wn} | {bd(c[0])} ({storms(c[0]['d'])}) | {bd(c[1])} ({storms(c[1]['d'])}) | {bd(c[2])} | {bd(c[3])} |")
    pick = None
    for n, regs in SETS:
        for sp, wn in WIN.items():
            y = sub(x, ok & np.isin(x["reg"], regs) & (x["sp"] == sp))
            if not len(y["w"]): continue
            print(f"\n### {n}, {wn}, cold snow days, by OUR water F (mm)"); tab(y, "F", (0, 10, 25, 50, 1e4), "F")
            print(f"\n{n}, {wn}, by MEASURED water (count only; biased)"); tab(y, "w", (2.5, 10, 25, 50, 1e4), "measured")
            print(f"\n{n}, {wn}, F >= 25, by temperature"); tab(sub(y, y["F"] >= 25), "T", (-30, -6, -4, -2, -1, 0.01), "T")
            z = sub(y, y["F"] >= 25)
            if len(z["w"]):
                k = solve(z["s"], z["w"], z["line"], z["F"]); r = krange(z)
                print(f"k = {k:.3f} ({r[0]:.3f} to {r[1]:.3f}); board-days {bd(z)}, storms {storms(z['d'])}; median F {np.median(z['F']):.0f}, max F {z['F'].max():.0f}")
                if sp == "train" and pick is None and bd(z) >= 30 and storms(z["d"]) >= 12:
                    pick = (n, k, r)
    print("\nFREEZE:", "none: no set reaches 30 board-days and 12 storms" if pick is None else f"none: k's low end is 0 in {pick[0]} (k {pick[1]:.3f}, {pick[2][0]:.3f} to {pick[2][1]:.3f})" if pick[2][0] <= 0 else f"{pick[0]}, k = {pick[1]:.3f} ({pick[2][0]:.3f} to {pick[2][1]:.3f})")


def snotel():
    print("\n## Settled depth: SNOTEL hourly peak depth gain per water (SWE gain), strict mid, T at mid <= -1 C. Descriptive; settling included")
    print("| region | winter | SWE gain mm | days | storms | sum ratio | median |\n|---|---|---|---|---|---|---|")
    r = con.execute(f"""SELECT region, split, station_id, local_date, any_value(obs_swe_gain_mm), any_value(obs_depth_peak_gain_cm), any_value(obs_precip_gain_mm), avg(fc_temp_c) FROM read_parquet('{pairs}')
        WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND tier = 'mid' AND pair_quality = 'strict' AND lead_day = 1 AND obs_swe_gain_mm >= 5 AND obs_depth_peak_gain_cm IS NOT NULL
        AND region IN ('California', 'Nevada') GROUP BY ALL HAVING avg(fc_temp_c) <= -1""").fetchall()
    for sp, wn in WIN.items():
        for a, b in ((5, 10), (10, 25), (25, 50), (50, 151)):
            y = {(q[2], q[3]): q for q in r if q[1] == sp and a <= q[4] < b}.values()
            if y:
                print(f"| CA + NV | {wn} | {a}-{b} | {len(y)} | {storms(np.array([q[3] for q in y], 'datetime64[D]'))} | {10 * sum(q[5] for q in y) / sum(q[4] for q in y):.1f} | {np.median([10 * q[5] / q[4] for q in y]):.1f} |")
    print("\n## Stations standing for Sierra resorts, and their largest 5-day gains")
    st = con.execute(f"SELECT resort_id, station_id, any_value(pair_quality), any_value(station_km), any_value(station_delev_m) FROM read_parquet('{pairs}') WHERE tier = 'mid' AND region IN ('California', 'Nevada') AND station_id IS NOT NULL GROUP BY ALL ORDER BY 1").fetchall()
    for s in st: print("pair:", *s)
    ids = sorted({s[1] for s in st} | {"784:CA:SNTL", "1331:CA:SNTL", "462:CA:SNTL"})
    v = con.execute(f"""SELECT station_id, variable, CAST(CAST(valid_start AS TIMESTAMPTZ) AS DATE) AS d, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)), any_value(unit) FROM read_parquet('{arch}/source=snotel/**/*.parquet', union_by_name = true, hive_partitioning = false)
        WHERE kind = 'observation' AND period_label = 'daily' AND variable IN ('swe', 'precip_accum') AND value IS NOT NULL AND station_id IN ({','.join("'" + i + "'" for i in ids)}) GROUP BY ALL""").fetchall()
    ser = {}
    for i, var, d, x, u in v:
        assert u == "mm", u
        ser.setdefault((i, var), {})[np.datetime64(d)] = x
    for (i, var), x in sorted(ser.items()):
        g = sorted(((x[d + 5] - x[d], d) for d in x if d + 5 in x), reverse=True)
        top = []
        for q in g:
            if all(abs((q[1] - t[1]).astype(int)) >= 5 for t in top): top.append(q)
            if len(top) == 4: break
        print(i, var, f"{len(x)} days {min(x)} to {max(x)}; largest 5-day gains (mm, first day):", "; ".join(f"{a:.0f} {b}" for a, b in top))


def raw_boards():
    print("\n## Every archived California and Nevada board (up to 5 per resort), all temperatures")
    p = f"{arch}/source=cocorahs/**/*.parquet"
    r = con.execute(f"""WITH m AS (SELECT DISTINCT station_id FROM read_parquet('{p}', union_by_name = true, hive_partitioning = false) WHERE kind = 'mapping'),
        o AS (SELECT station_id, valid_end, variable, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) v, any_value(elevation_m) e FROM read_parquet('{p}', union_by_name = true, hive_partitioning = false)
              WHERE kind = 'observation' AND variable IN ('precip_24h', 'new_snow_24h') AND value IS NOT NULL AND (station_id LIKE 'CA-%' OR station_id LIKE 'NV-%') AND station_id IN (SELECT station_id FROM m) GROUP BY ALL)
        SELECT a.station_id, a.e, CAST(CAST(a.valid_end AS TIMESTAMPTZ) AS DATE), a.v, b.v FROM o a JOIN o b USING (station_id, valid_end) WHERE a.variable = 'precip_24h' AND b.variable = 'new_snow_24h'""").fetchall()
    print("| winter | min height m | 25 mm+ board-days (stations, storms) | with snow | 50 mm+ | with snow |\n|---|---|---|---|---|---|")
    for y in (2024, 2025, 2026):
        for h in (0, 1800):
            z = [q for q in r if (q[2].year if q[2].month >= 7 else q[2].year - 1) == y and (q[1] or 0) >= h]
            c = [[q for q in z if q[3] >= t] for t in (25, 50)]
            print(f"| {y}-{y - 1999} | {h} | {len(c[0])} ({len({q[0] for q in c[0]})}, {storms(np.array([q[2] for q in c[0]], 'datetime64[D]'))}) | {sum(q[4] > 0 for q in c[0])} | {len(c[1])} | {sum(q[4] > 0 for q in c[1])} |")


boards(); raw_boards(); snotel()
