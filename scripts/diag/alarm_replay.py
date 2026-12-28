#!/usr/bin/env python3
"""Read-only: how often sanity alarms would have fired on our water, and what fell. Never merge. Public sources only. Alarms are never tuning targets.
    python3 scripts/diag/alarm_replay.py <pairs.parquet> <archiveDir with source=snotel, dynamical-ens, nbm> <alarm_live.json>
Alarms, fixed before the run (no other threshold is tried):
  ENS1  a day of ours 25 mm+ above every one of the 82 members (ECMWF 51 + GEFS 31, 00Z run of the issue date, water over the same local day)
  ENS3  our first 3 days together 50 mm+ and above every member's own 3-day total (same run)
  REC   our 1, 2, 3 or 4-day total (from day 1) above the largest gain the resort's station had over that many days before the issue date (gauge or SWE, the larger; archive from 2020-11)
  NBM   a day of ours 25 mm+ and at least twice NBM's (newest cycle issued the same local date)
  MED   a day of ours 25 mm+ and at least 2.5 x the ensemble median (each model half the weight)
Rows as in error_budget.py. Truth = gauge. A resort-issue-lead is one row. The live part prints forecasts only: nothing that fell after 2026-12-25 is read.
"""
import json
import sys
from pathlib import Path

sys.argv, ARGS = [sys.argv[0], sys.argv[1], "-", sys.argv[2]], sys.argv[1:]
import duckdb  # noqa: E402
import numpy as np  # noqa: E402

src = (Path(__file__).parent / "error_budget.py").read_text().split("\nx = load(); print(")[0]
exec(compile(src, "error_budget.py", "exec"))  # same loader, blend and storm rules
live = json.loads(Path(ARGS[2]).read_text())
TZ = {r["id"]: r["tz"] for r in RZ}
x = load(); keep = np.isin(x["reg"], WESTR) & np.isfinite(x["G"]); x = sub(x, keep)
con.execute("CREATE TABLE q(rid VARCHAR, d DATE, i DATE, ws TIMESTAMPTZ, we TIMESTAMPTZ)")
want = {(r, d, d - np.timedelta64(int(l), "D")) for r, d, l in zip(x["rid"], x["d"], x["l"])}
for p in live:
    i = np.datetime64(p["fetchedAt"][:10])
    if p["fetchedAt"] < "2026-12-28": want |= {(r, np.datetime64(d), i) for r, v in p["resorts"].items() for d in v}
    else: want |= {(r, np.datetime64(d), np.datetime64("2026-12-27")) for r, v in p["resorts"].items() for d in v}
con.execute("CREATE TABLE q0(rid VARCHAR, d DATE, i DATE, tz VARCHAR)")
con.executemany("INSERT INTO q0 VALUES (?,?,?,?)", [(str(a), str(b), str(c), TZ[a]) for a, b, c in want])
con.execute("INSERT INTO q SELECT rid, d, i, timezone(tz, CAST(d AS TIMESTAMP)), timezone(tz, CAST(d AS TIMESTAMP) + INTERVAL 1 DAY) FROM q0")
ens = {}
for md in sorted(Path(arch, "source=dynamical-ens").glob("month=*")):
    fs = [str(p) for p in sorted(md.glob("*.parquet"))]
    if not fs: continue
    r = con.execute(f"""WITH b AS (SELECT resort_id rid, model, member, CAST(issued_at AS TIMESTAMPTZ) init, CAST(valid_start AS TIMESTAMPTZ) vs, CAST(valid_end AS TIMESTAMPTZ) ve, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) v
          FROM read_parquet({fs}, union_by_name = true, hive_partitioning = false) WHERE kind = 'forecast' AND variable = 'precip' AND value IS NOT NULL AND model IN ('ecmwf_ifs_ens','gefs') AND hour(CAST(issued_at AS TIMESTAMPTZ)) = 0
          AND resort_id IN (SELECT rid FROM q) GROUP BY ALL),
        m AS (SELECT q.rid, q.d, q.i, model, member, sum(v * epoch(least(ve, we) - greatest(vs, ws)) / epoch(ve - vs)) amt, sum(epoch(least(ve, we) - greatest(vs, ws))) cov, any_value(epoch(we - ws)) len
          FROM q JOIN b ON b.rid = q.rid AND CAST(b.init AS DATE) = q.i AND vs < we AND ve > ws GROUP BY ALL)
        SELECT rid, d, i, model, list(amt ORDER BY member) FROM m WHERE abs(cov - len) < 36 GROUP BY ALL""").fetchall()
    for a, d, i, m, v in r: ens.setdefault((a, np.datetime64(d), np.datetime64(i)), {})[m] = np.array(v, float)
    print("ensemble", md.name, len(r), file=sys.stderr)
ens = {k: (v["ecmwf_ifs_ens"], v["gefs"]) for k, v in ens.items() if len(v.get("ecmwf_ifs_ens", ())) == 51 and len(v.get("gefs", ())) == 31}


def med(e):
    v = np.concatenate(e); w = np.r_[np.full(51, 1 / 51), np.full(31, 1 / 31)]; o = np.argsort(v); return float(np.interp(.5, (np.cumsum(w[o]) - w[o] / 2) / 2, v[o]))


nbm = {}
for a, d, i, v in con.execute(f"""SELECT resort_id, local_date, local_date - CAST(lead_day AS INTEGER), arg_max(fc_amount, issue_ts) FROM read_parquet('{pairs}') WHERE source = 'nbm' AND NOT paid AND space = 'liquid' AND tier = 'mid' AND lead_day BETWEEN 1 AND 7 GROUP BY ALL""").fetchall():
    nbm[(a, np.datetime64(d), np.datetime64(i))] = v
fs = [str(p) for p in Path(arch, "source=nbm").rglob("*.parquet")]
for a, d, i, v in con.execute(f"""WITH b AS (SELECT resort_id rid, CAST(issued_at AS TIMESTAMPTZ) init, CAST(valid_start AS TIMESTAMPTZ) vs, CAST(valid_end AS TIMESTAMPTZ) ve, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) v FROM read_parquet({fs}, union_by_name = true, hive_partitioning = false)
      WHERE variable = 'precip' AND value IS NOT NULL AND CAST(issued_at AS TIMESTAMPTZ) = TIMESTAMPTZ '2026-12-27 12:00:00+00' GROUP BY ALL)
    SELECT q.rid, d, i, sum(v * epoch(least(ve, we) - greatest(vs, ws)) / epoch(ve - vs)) FROM q JOIN b ON b.rid = q.rid AND i = DATE '2026-12-27' AND vs < we AND ve > ws GROUP BY ALL HAVING abs(sum(epoch(least(ve, we) - greatest(vs, ws))) - any_value(epoch(we - ws))) < 36""").fetchall():
    nbm[(a, np.datetime64(d), np.datetime64(i))] = v
print("cases", len(x["F"]), "ensemble days", len(ens), "nbm days", len(nbm))
ser, _ = snotel(); STN = dict(zip(x["rid"], x["st"])); rec_c = {}


def record_before(rid, n, i):
    k = (rid, n)
    if k not in rec_c:
        g = {}
        for v in ("precip_accum", "swe"):
            z = ser.get((STN.get(rid), v), {})
            for d in z:
                if d + n in z and 0 <= z[d + n] - z[d] <= 150 * n: g[d + n] = max(g.get(d + n, 0), z[d + n] - z[d])
        ds = np.array(sorted(g)); rec_c[k] = (ds, np.maximum.accumulate(np.array([g[d] for d in ds])) if len(ds) else ds)
    ds, m = rec_c[k]; j = np.searchsorted(ds, int(i.astype(int)), "right") - 1
    return (m[j], j + 1) if j >= 0 else (np.nan, 0)


issue = x["d"] - x["l"].astype("timedelta64[D]"); idx = {(a, i, int(l)): j for j, (a, i, l) in enumerate(zip(x["rid"], issue, x["l"]))}; n = len(x["F"])
top, mdn, nb = np.full(n, np.nan), np.full(n, np.nan), np.full(n, np.nan)
for j in range(n):
    e = ens.get((x["rid"][j], x["d"][j], issue[j]))
    if e: top[j], mdn[j] = max(a.max() for a in e), med(e)
    v = nbm.get((x["rid"][j], x["d"][j], issue[j])); nb[j] = np.nan if v is None else v
ju, sound = x["sp"] != "train", (x["l"] <= 4) | (x["sp"] == "live")


def line(name, F, G, d, m, base):
    if not m.any(): print(f"| {name} | 0 of {base.sum()} |"); return
    c = base & ~m; w = m & (F > 0)
    b = blocks(d[m], d[m], True); k = b.max() + 1; f, o = np.bincount(b, F[m], k), np.bincount(b, G[m], k); i = np.random.default_rng(3).integers(0, k, (NB, k)); v = o[i].sum(1) / f[i].sum(1)
    ctl = f"{G[c].sum() / F[c].sum():.2f}; {(G[c] < F[c] / 1.5).mean():.0%}" if c.any() else "-"
    print(f"| {name} | {m.sum()} of {base.sum()} | {len(np.unique(d[m]))}/{len(np.unique(storms(d[m])[1]))} | {F[m].mean():.0f} | {G[m].mean():.0f} | {G[m].sum() / F[m].sum():.2f} ({np.percentile(v, 5):.2f}-{np.percentile(v, 95):.2f}) | {(G[m] < F[m] / 1.5).mean():.0%} | {(G[m] >= F[m]).mean():.0%} | {ctl} |")


for area, regs in (("West", WESTR), ("California", ("California",))):
    print(f"\n## {area}, 2025-26 and this season. 'no alarm' = the other forecasts of the same size class\n| alarm, leads | fired | dates/storms | said mm | fell | fell/said (90% by storm) | too high by half or more | reached | no alarm: fell/said; too high by half |\n|" + "---|" * 9)
    for nm, lm in (("1-3", x["l"] <= 3), ("4-7", (x["l"] >= 4) & sound)):
        a = np.isin(x["reg"], regs) & ju & lm & (x["F"] >= 25)
        for al, v, r in (("ENS1", top, 1.0), ("NBM x2", nb, 2.0), ("MED x2.5", mdn, 2.5)):
            base = a & np.isfinite(v); line(f"{al}, {nm}", x["F"], x["G"], x["d"], base & (x["F"] > r * np.nan_to_num(v)), base)
    for N in (1, 2, 3, 4):
        rows = []
        for j in np.flatnonzero(np.isin(x["reg"], regs) & ju & (x["l"] == 1)):
            js = [idx.get((x["rid"][j], issue[j], l)) for l in range(1, N + 1)]
            if None in js: continue
            r, cnt = record_before(x["rid"][j], N, issue[j]); E = [ens.get((x["rid"][k], x["d"][k], issue[k])) for k in js]
            t3 = max(sum(e[z] for e in E).max() for z in (0, 1)) if all(E) else np.nan
            rows.append((x["d"][j], x["F"][js].sum(), x["G"][js].sum(), r if cnt >= 300 else np.nan, t3))
        d, F, G, R, T = (np.array([q[z] for q in rows]) for z in range(5)); big = F >= 25 * N if N < 3 else F >= 50
        line(f"REC {N}-day", F, G, d, big & np.isfinite(R) & (F > R), big & np.isfinite(R))
        if N == 3: line("ENS3 3-day", F, G, d, big & np.isfinite(T) & (F > np.nan_to_num(T, nan=1e9)), big & np.isfinite(T))
print("\n## Live, forecasts only: ours against the members of the 00Z run of 12-27 (12-26 pass 05:30Z uses 12-27 00Z too), station records and NBM 12Z")
for p in live:
    i = np.datetime64("2026-12-27"); print(f"\n### pass {p['fetchedAt']} ({p['commit']})\n| resort | day by day: ours / top member / median / NBM mm | 3-day ours / top member / record | 5-day ours / top member / record | alarms |\n|---|---|---|---|---|")
    for r, v in p["resorts"].items():
        ds = sorted(k for k in v if k > p["fetchedAt"][:10])[:5] if p["fetchedAt"] > "2026-12-28" else sorted(k for k in v if k > "2026-12-27")[:5]
        if sum(v[k][1] for k in ds) < 75: continue
        c, al, E = [], [], []
        for k in ds:
            e = ens.get((r, np.datetime64(k), i)); f = v[k][1]; b = nbm.get((r, np.datetime64(k), i)); E.append(e)
            c.append(f"{k[5:]} {f:.0f}/{max(a.max() for a in e):.0f}/{med(e):.0f}/{'-' if b is None else round(b)}" if e else f"{k[5:]} {f:.0f}/-")
            if e and f >= 25 and f > max(a.max() for a in e): al.append("ENS1 " + k[5:])
            if e and f >= 25 and f >= 2.5 * med(e): al.append("MED " + k[5:])
            if b is not None and f >= 25 and f >= 2 * b: al.append("NBM " + k[5:])
        o = []
        for N in (3, 5):
            f = sum(v[k][1] for k in ds[:N]); t = max(sum(e[z] for e in E[:N]).max() for z in (0, 1)) if all(E[:N]) else np.nan; q, cnt = record_before(r, N, i)
            o.append(f"{f:.0f} / {t:.0f} / {q:.0f}{'' if cnt >= 600 else ' (short record)'}")
            if N == 3 and f >= 50 and f > t: al.append("ENS3")
            if q == q and f > q: al.append(f"REC {N}-day")
        print(f"| {r} | {'; '.join(c)} | {o[0]} | {o[1]} | {', '.join(al) or 'none'} |")
