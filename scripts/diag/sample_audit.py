#!/usr/bin/env python3
"""Read-only: how many INDEPENDENT observations stand behind every fitted or judged number in the chain, and whether the published ranges survive honest resampling. Never merge. Public only.
    python3 scripts/diag/sample_audit.py <dir with pairs.parquet, wpairs.parquet, temp_pairs.parquet>
Independent = one station on one day (station-day); a storm = dates with an event no more than 2 days apart. Rows also count the same station-day once per model, lead and resort.
Re-judging: the repo's own code (slr.py, blend.py, bands.py, temps.py), unchanged except (1) dates are resampled in 7-day blocks instead of single dates, (2) a station that stands
for several resorts is kept once. Same seeds. Shipped settings are only compared, nothing is written. Seen data; no rule, ratio formula or factor is proposed here."""
import re
import sys
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
D = Path(sys.argv[1]); sys.path.insert(0, str(ROOT / "scripts/model"))


def mod(name, patch=False):
    s = (ROOT / f"scripts/model/{name}.py").read_text(); n = 0
    if patch:
        s, n = re.subn(r"np\.unique\(((?:r|te|sf)\[\"(?:local_date|end_date)\"\](?:\[\w+\])?|dates\[idx\])", r"np.unique(_WK(\1)", s)
    g = {"__name__": f"{name}_x", "__file__": str(ROOT / f"scripts/model/{name}.py"), "_WK": lambda d: np.asarray(d).astype("datetime64[D]").astype(int) // 7}
    import types
    m = types.ModuleType(f"{name}_{'wk' if patch else 'day'}"); sys.modules[m.__name__] = m; m.__dict__.update(g); m.__dict__["__name__"] = m.__name__
    exec(compile(s, name, "exec"), m.__dict__)
    return m, n


def storms(d):
    d = np.unique(np.asarray(d).astype("datetime64[D]")).astype(int)
    return 0 if not len(d) else int((np.diff(d) > 2).sum() + 1)


def ind(st, d, extra=""):
    d = np.asarray(d).astype("datetime64[D]"); k = set(zip(np.asarray(st).astype(str), d.astype(str)))
    return f"{len(k)} station-days, {len(set(np.asarray(st).astype(str)))} stations, {len(np.unique(d))} dates, {storms(d)} storms{extra}"


def ratio_line():
    print("\n## 1. The snow-ratio lines (slr.py): rows against independent board-days")
    S, _ = mod("slr"); W, n = mod("slr", True); print("date groupings patched in slr.py:", n)
    con = duckdb.connect(); con.execute("SET TimeZone='UTC'"); S.load(con, D / "pairs.parquet", D / "wpairs.parquet")
    r = con.execute(f"""SELECT resort_id, station_id, truth_source, macro, ws, end_date, source_label, lead_day, t_st, snow_cm * 10 / water_mm slr, water_mm, elev_class FROM d WHERE split = 'train' AND lead_day BETWEEN 1 AND 3 AND water_mm >= {S.MIN_WATER_MM}
        AND snow_cm > 0 AND t_st <= {S.MAX_T_C} AND snow_cm * 10 / water_mm BETWEEN 1 AND 50""").fetchnumpy()
    st = np.array([f"{a}:{b}" for a, b in zip(r["truth_source"], r["station_id"])])
    p = S.fit(con); print("refit on today's table:", {k: {a: v.get(a) for a in ("n", "a", "b", "a_raw", "b_raw")} for k, v in p["regions"].items()}, "pooled", p["a"], p["b"], p["n_days"])
    print("| region | rows (called station-days) | rows per board-day | independent | water 10+ mm | 25+ mm | temperature span C |\n|---|---|---|---|---|---|---|")
    for g in ("ALL",) + tuple(np.unique(r["macro"])):
        m = np.ones(len(st), bool) if g == "ALL" else r["macro"] == g; k = len(set(zip(st[m], r["end_date"][m].astype(str))))
        f = lambda t: (lambda q: f"{len(set(zip(st[q], r['end_date'][q].astype(str))))} days, {storms(r['end_date'][q])} storms")(m & (r["water_mm"] >= t))  # noqa: E731,B023
        print(f"| {g} | {m.sum()} | {m.sum() / k:.1f} | {ind(st[m], r['end_date'][m])} | {f(10)} | {f(25)} | {r['t_st'][m].min():.0f} to {r['t_st'][m].max():.0f} |")
    m = r["macro"] == "Sierra & Cascades"
    for s in np.unique(st[m]): print("  Sierra & Cascades board", s, "days", len(np.unique(r["end_date"][m & (st == s)])), "class", sorted(set(r["elev_class"][m & (st == s)])), "standing for", sorted(set(r["resort_id"][m & (st == s)])))
    # uncertainty: resample storms (all boards together), refit with the code's own line(), its row-count shrinking and thresholds; then with board-days as n
    u = np.unique(r["end_date"].astype("datetime64[D]")).astype(int); sid = np.cumsum(np.r_[0, np.diff(u) > 2]); wk = u // 7
    T = np.array([-1., -3., -6., -10.]); rng = np.random.default_rng(20261228)
    for nm, blk in (("storms", sid), ("7-day blocks", wk), ("single rows, as the counts imply", None)):
        out = {"raw": [], "shipped rule": [], "pooled": [], "board-days as n": [], "own minus pooled": []}; fail = 0
        b = blk[np.searchsorted(u, r["end_date"].astype("datetime64[D]").astype(int))] if blk is not None else np.arange(len(st)); ub = np.unique(b); rows = [np.flatnonzero(b == x) for x in ub] if blk is not None else None
        for _ in range(600):
            i = np.concatenate([rows[j] for j in rng.integers(0, len(ub), len(ub))]) if rows else rng.integers(0, len(st), len(st))
            q = i[m[i]]; a = S.line(r["t_st"][i], r["slr"][i]); o = S.line(r["t_st"][q], r["slr"][q])
            if a is None or o is None: fail += 1; continue
            kd = len(set(zip(st[q], r["end_date"][q].astype(str)))); w, w2 = len(q) / (len(q) + 200), kd / (kd + 200); P, O = a[0] + a[1] * T, o[0] + o[1] * T
            out["raw"].append(O); out["pooled"].append(P); out["shipped rule"].append(w * O + (1 - w) * P); out["board-days as n"].append(w2 * O + (1 - w2) * P); out["own minus pooled"].append(w * (O - P))
        print(f"\nresampling {nm} ({len(ub) if rows else len(st)} units; {fail} draws gave no line): ratio at -1 / -3 / -6 / -10 C, median (90%)")
        for k, v in out.items(): v = np.array(v); print(f"  {k}: " + "; ".join(f"{np.median(v[:, j]):.1f} ({np.percentile(v[:, j], 5):.1f} to {np.percentile(v[:, j], 95):.1f})" for j in range(4)))
    kd = len(set(zip(st[m], r["end_date"][m].astype(str)))); print(f"shrink weight on the region's own line: {m.sum() / (m.sum() + 200):.2f} with rows, {kd / (kd + 200):.2f} with board-days; the code's minimum for an own line is {S.MIN_REGION_DAYS} 'days'")
    # promotions again
    j = con.execute("SELECT macro, truth_source || ':' || station_id st, end_date, snow_cm, lead_day, count(*) OVER () n FROM d WHERE split = 'test' AND lead_day BETWEEN 1 AND 5").fetchnumpy()
    for g in ("Sierra & Cascades", "Rockies", "Northeast"):
        m = j["macro"] == g; e = m & (j["snow_cm"] >= 10); print(f"judged 2025-26, {g}: rows {m.sum()}, {ind(j['st'][m], j['end_date'][m])}; 10 cm events: rows {e.sum()}, {ind(j['st'][e], j['end_date'][e])}")
    def both(c, tag):
        for nm, M in (("single dates (as shipped)", S), ("7-day blocks", W)):
            q = M.fit(c); res, prom, _, rg = M.evaluate(c, q); ph, _ = M.phase_check(c, q); wm, _ = M.warm_check(c, q)
            print(f"{tag}, {nm}: promote by lead {prom}; regions {[(x['region'], x.get('range'), x['status']) for x in rg]}; phase {ph}; warm {wm['promote']}"); print("   10 cm gain over 7:1 by lead:", [(x["lead"], x["events"], x["gain_range"]) for x in res if x["thr"] == 10])
    both(con, "all rows")
    con.execute("CREATE TEMP TABLE one AS SELECT truth_source, station_id, min(resort_id) resort_id FROM d GROUP BY ALL"); con.execute("DELETE FROM d WHERE (truth_source, station_id, resort_id) NOT IN (SELECT (truth_source, station_id, resort_id) FROM one)")
    both(con, "one resort per board")
    w = con.execute(f"SELECT avg(t_st) t, truth_source || ':' || station_id st, any_value(end_date) d, count(DISTINCT resort_id) k FROM d WHERE split = 'train' AND lead_day BETWEEN 1 AND 3 AND water_mm >= {S.MIN_WATER_MM} GROUP BY truth_source, station_id, resort_id, ws, we").fetchnumpy()
    print("warm cap bins (code asks 30 windows each), independent:", "; ".join(f"{a}..{a + 1}: {ind(w['st'][k], w['d'][k])}" for a in range(-3, 3) for k in [(w["t"] >= a) & (w["t"] < a + 1)]))


def blend():
    print("\n## 2. Region factors, weights, blend scores, trace floor, bands (blend.py, bands.py)")
    B, _ = mod("blend"); Wk, n = mod("blend", True); print("date groupings patched in blend.py:", n)
    P = D / "pairs.parquet"
    def con_(dd):
        c = duckdb.connect(); c.execute(f"CREATE VIEW p AS SELECT * FROM read_parquet('{P}')"); B.load(c)
        c.execute(f"CREATE TABLE sm AS SELECT resort_id, any_value(station_id) st, count(DISTINCT station_id) k FROM p WHERE source = '{B.SOURCE}' AND pair_quality = 'strict' AND tier = 'mid' AND space = 'liquid' AND obs IS NOT NULL GROUP BY 1")
        if dd: c.execute("DELETE FROM d WHERE resort_id NOT IN (SELECT min(resort_id) FROM sm GROUP BY st)")
        return c
    c = con_(False); r = c.execute("SELECT region, model, lead, split, d.resort_id, st, local_date, obs FROM d JOIN sm USING (resort_id) WHERE model = 'ecmwf_ifs025' AND lead = 1").fetchnumpy()
    print("Factor fit, winter 2024-25. One factor = one region, model and lead. 'wet' counts obs >= 1 mm, the n in the shrinking\n| region | resorts | resort-days (n used) | independent | wet resort-days (n used) | wet, independent | 10+ mm, independent |\n|---|---|---|---|---|---|---|")
    tr = r["split"] == "train"
    for g in np.unique(r["region"]):
        m = tr & (r["region"] == g); w, t = m & (r["obs"] >= 1), m & (r["obs"] >= 10)
        if m.any(): print(f"| {g} | {len(np.unique(r['resort_id'][m]))} | {m.sum()} | {ind(r['st'][m], r['local_date'][m])} | {w.sum()} | {ind(r['st'][w], r['local_date'][w])} | {ind(r['st'][t], r['local_date'][t])} |")
    print(f"weights and errors per model and lead: {tr.sum()} resort-days = {ind(r['st'][tr], r['local_date'][tr])}; table rows over 3 models x 7 leads: {tr.sum() * 21}")
    # factor uncertainty by storm-size blocks
    q = c.execute("SELECT region, model, lead, local_date, sum(obs) o, sum(fc) f FROM d WHERE split = 'train' GROUP BY ALL").fetchnumpy(); rng = np.random.default_rng(3)
    print("factor range from resampling weeks of the fitting winter, raw ratio obs/forecast before shrinking (90%), leads 1, 3, 4:")
    for g in ("California", "Utah", "Colorado", "Wyoming", "Nevada", "Canada"):
        s = []
        for mdl in ("ecmwf_ifs025", "gfs_seamless", "gem_seamless"):
            for l in (1, 3, 4):
                m = (q["region"] == g) & (q["model"] == mdl) & (q["lead"] == l); b = np.unique(q["local_date"][m].astype("datetime64[D]").astype(int) // 7, return_inverse=True)[1]; k = b.max() + 1; i = rng.integers(0, k, (2000, k)); a, e = np.bincount(b, q["o"][m], k), np.bincount(b, q["f"][m], k); v = a[i].sum(1) / e[i].sum(1); s.append(f"{mdl[:3]}{l} {a.sum() / e.sum():.2f} ({np.percentile(v, 5):.2f}-{np.percentile(v, 95):.2f})")
        print("  ", g, "; ".join(s))
    te = r["split"] == "test"
    for t in (2.5, 10, 20, 40): m = te & (r["obs"] >= t); print(f"judged 2025-26, events {t}+ mm per lead: {m.sum()} resort-days = {ind(r['st'][m], r['local_date'][m])}")
    for dd in (False, True):
        for nm, M in (("single dates (as published)", B), ("7-day blocks", Wk)):
            c = con_(dd); p = M.fit(c); res, _ = M.evaluate(c, p); fl, pr, _ = M.trace_floor(c, p)
            print(f"blend minus best single model, {'one resort per station' if dd else 'all resorts'}, {nm}: " + "; ".join(f"L{x['lead']} {x['thr']:g} mm {x['vs_best']:+.3f} ({x['range']}){'*' if x['real'] else ''}" for x in res)); print("   trace floor", fl, "promote", pr)
    print("* = the range is above 0")
    A, _ = mod("bands"); A2, n = mod("bands", True); c = con_(False); p = B.fit(c); z = A.blended(c, p); sp, f, o = np.asarray(z["split"]), np.asarray(z["f"], float), np.asarray(z["obs"], float); L, dt = np.asarray(z["lead"]), np.asarray(z["local_date"]); mp = dict(c.execute("SELECT resort_id, st FROM sm").fetchall()); s = np.array([mp[i] for i in z["resort_id"]])
    tb = A.fit_bands(L[sp == "train"], f[sp == "train"], o[sp == "train"]); print("bands: patched", n, "edges", A.EDGES)
    for g, lv in A.GROUPS.items():
        for b in range(len(A.EDGES)):
            m = (sp == "train") & (L >= lv[0]) & (L <= lv[1]) & (np.searchsorted(A.EDGES, f, side="right") - 1 == b)
            if b >= len(A.EDGES) - 3: print(f"  bands cell leads {g}, forecast {A.EDGES[b]:g}+ mm: {m.sum()} rows = {ind(s[m], dt[m])}; code minimum {A.MIN_N} rows{'; borrowed' if tb[g].get(str(b), {}).get('borrowed') else ''}")
    for nm, M in (("single dates", A), ("7-day blocks", A2)):
        t = sp == "test"; print(f"  coverage 2025-26, {nm}: " + "; ".join(f"{x['group']} likely {x['likely']:.0%} ({x['likely_range'][0]:.0%}-{x['likely_range'][1]:.0%}) possible {x['possible']:.0%} ({x['possible_range'][0]:.0%}-{x['possible_range'][1]:.0%})" for x in M.judge(tb, L[t], f[t], o[t], dt[t].astype(str))))


def bigday():
    print("\n## 3. The 25 mm limit test (run 52130394408): acted days")
    src = (Path(__file__).parent / "error_budget.py").read_text().split("\nx = load(); print(")[0]
    g = {"__name__": "eb", "__file__": __file__}; old = sys.argv; sys.argv = ["x", str(D / "pairs.parquet"), "-", "-"]; exec(compile(src, "eb", "exec"), g); sys.argv = old
    x = g["load"](); v = np.zeros(len(x["F"]))
    for m in "EUC": v += x["p" + m]
    k = np.isin(x["reg"], g["WESTR"] + ("Canada",)) & (x["sp"] != "train") & np.isfinite(x["S"]) & (x["l"] <= 3); L = np.where(x["raw"] > 25, x["raw"] + (v - x["raw"]) * 25 / np.maximum(x["raw"], 1e-9), v); a = k & (x["raw"] > 25) & (abs(v - L) >= 1)
    print(f"all judged: {k.sum()} rows = {ind(x['st'][k], x['d'][k])}\nacted: {a.sum()} rows = {ind(x['st'][a], x['d'][a])}")
    for t in (10, 20, 40, 60, 80): m = k & (x["S"] >= t); print(f"events {t}+ mm: {m.sum()} rows = {ind(x['st'][m], x['d'][m])}")
    for nm, m in (("budget West F 25+", k & np.isin(x["reg"], g["WESTR"]) & (x["F"] >= 25)), ("budget West F 50+", k & np.isin(x["reg"], g["WESTR"]) & (x["F"] >= 50)), ("budget California F 25+", k & (x["reg"] == "California") & (x["F"] >= 25)), ("budget California F 50+", k & (x["reg"] == "California") & (x["F"] >= 50))): print(f"{nm}: {m.sum()} rows = {ind(x['st'][m], x['d'][m])}")


def temps():
    print("\n## 4. Temperature model (temps.py)")
    A, _ = mod("temps"); W, n = mod("temps", True); print("patched:", n); f = D / "temp_pairs.parquet"
    c = duckdb.connect(); cols = [x[0] for x in c.execute(f"DESCRIBE SELECT * FROM read_parquet('{f}')").fetchall()]; print("columns:", ", ".join(cols)); st = "station_id" if "station_id" in cols else "resort_id"
    r = c.execute(f"SELECT resort_id, any_value({st}) st, local_date, split, var, count(*) n FROM read_parquet('{f}') WHERE source = '{A.SOURCE}' AND NOT paid AND pair_quality = 'strict' AND tier = 'mid' AND fc_adj IS NOT NULL AND lead_day BETWEEN 1 AND 7 AND split IN ('train','test') AND obs IS NOT NULL GROUP BY resort_id, local_date, split, var").fetchnumpy()
    for s in ("train", "test"):
        for v in ("hi", "lo", "lift"): m = (r["split"] == s) & (r["var"] == v); print(f"{s} {v}: rows {r['n'][m].sum():.0f}, resort-days {m.sum()} = {ind(r['st'][m], r['local_date'][m])}, weeks {len(np.unique(r['local_date'][m].astype('datetime64[D]').astype(int) // 7))}")
    import json, tempfile
    for nm, M in (("single dates (as shipped)", A), ("7-day blocks", W)):
        o = Path(tempfile.mkdtemp()); M.main(f, o); j = json.loads((o / "temp-model.json").read_text()); print(nm, "promote", {a: {k: v for k, v in b.items() if not v} or "all leads" for a, b in j["promote"].items()}, "(leads listed are NOT promoted)")


import traceback  # noqa: E402
for fn in (ratio_line, blend, bigday, temps):
    try: fn()
    except Exception: print("FAILED", fn.__name__); traceback.print_exc(file=sys.stdout)
