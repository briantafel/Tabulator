#!/usr/bin/env python3
"""Read-only: where forecast-minus-observed WATER comes from, link by link, on all days and on big forecast days. Never merge. Public sources only.
    python3 scripts/diag/error_budget.py <pairs.parquet> <wpairs.parquet> <archiveDir with source=snotel>

DESCRIPTION OF SEEN DATES, NOT A TEST. Definitions, written before the first run:
Rows   Open-Meteo Previous Runs, strict mid-tier station pairs, all three models present, valid to 2026-12-25 and issued to 2026-12-24 (later issues
       belong to the registered forward test). West = CA NV OR UT CO WY ID MT NM (Washington left out as in every earlier replay). Judged = 2025-26 + this season; the factors were
       fitted on 2024-25, which is shown apart. Leads 5-7 use this season only (past GFS rows there hold a third of the water).
F      the shipped water: blend.json weights and factors, farRules at leads 4-7. raw = same weights, factor 1. eq = plain mean of the three.
G, S   the station's gauge gain and SWE gain. Rows need both.
Exact split, natural log of the ratio of sums over the selected rows (F >= 25 or 50 mm, or all rows):
  ln(F/S) = pillow ln(G/S) + factors ln(F/raw) + weights ln(raw/eq) + size ln(eq/Gtop) + placement ln(Gtop/G)
  Gtop = the sum of the N wettest gauge days in the same pool and lead, N = rows selected at that lead. size asks: are our N biggest days bigger than the
  station's N biggest days? placement (never below 0) is what is lost because our biggest days are not the station's biggest days. For all days placement is 0.
Range  90%, resampling storms (selected dates no more than 2 days apart; every pool date goes to the nearest storm); 7-day blocks for all days.
Weakness: order matters a little (factors are taken on days picked by F); selecting on F picks high misses by itself: that is the placement term.
"""
import json
import sys
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
M = ("ecmwf_ifs025", "gfs_seamless", "gem_seamless")
WESTR = ("California", "Nevada", "Oregon", "Utah", "Colorado", "Wyoming", "Idaho", "Montana", "New Mexico")
pairs, wpairs, arch = sys.argv[1:4]
blend = json.loads((ROOT / "public/blend.json").read_text())
slr = json.loads((ROOT / "public/slr.json").read_text())
fo = json.loads((ROOT / "public/blend-factor-overrides.json").read_text())
RZ = json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]
con = duckdb.connect(); con.execute("SET TimeZone='UTC'")
arr = lambda c: np.array([np.nan if v is None else v for v in c], float)  # noqa: E731
sub = lambda x, m: {k: v[m] for k, v in x.items()}  # noqa: E731
NB = 2000


def fac(m, l, reg):
    l = 4 if m == "gfs_seamless" and l > 4 else l
    return blend["factors"].get(f"{m}|{l}|{reg}", blend["pooled_factors"].get(f"{m}|{l}", 1.0))


def ship(raws, l, reg, rid):
    w = np.array([blend["weights"][str(l)][m] for m in M]); w = w / w.sum()
    one = rid in fo["waterFactorOne"] or (l >= 4 and rid in fo["leadRules"][0]["resorts"])
    f = np.array([1.0 if one else fac(m, l, reg) for m in M])
    raw, x = float((w * raws).sum()), float((w * raws * f).sum())
    if l >= 4 and raw > 25:
        x = raw + (x - raw) * 25 / raw
    flo = blend.get("trace_floor_mm", {}).get(str(l), 0) if blend.get("trace_floor_promote", {}).get(str(l)) else 0
    return raw, (0.0 if x < flo else x), w * f * raws, w


def load():
    r = con.execute(f"""SELECT resort_id, region, local_date, CAST(lead_day AS INT) l, split, any_value(station_id), any_value(truth_source), any_value(station_delev_m), any_value(station_km),
          any_value(obs_swe_gain_mm), any_value(obs_precip_gain_mm), bool_or(sensor_flag), avg(fc_temp_c), {', '.join(f"max(fc_amount) FILTER (split_part(source_label, ':', 2) = '{m}')" for m in M)}
        FROM read_parquet('{pairs}') WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid' AND lead_day BETWEEN 1 AND 7
          AND local_date <= DATE '2026-12-25' AND local_date - CAST(lead_day AS INTEGER) <= DATE '2026-12-24' AND split IN ('train','test','live') GROUP BY ALL""").fetchall()
    r = [q for q in r if all(v is not None for v in q[13:16])]
    c = list(zip(*r))
    x = {"rid": np.array(c[0]), "reg": np.array(c[1]), "d": np.array(c[2], "datetime64[D]"), "l": np.array(c[3], int), "sp": np.array(c[4]), "st": np.array(c[5], str), "src": np.array(c[6], str),
         "dz": arr(c[7]), "km": arr(c[8]), "S": arr(c[9]), "G": arr(c[10]), "flag": np.array([bool(v) for v in c[11]]), "t": arr(c[12])}
    R = np.array([[float(v) for v in q[13:16]] for q in r]); x["eq"] = R.mean(1); x["raw"], x["F"] = np.zeros(len(r)), np.zeros(len(r))
    P, W = np.zeros_like(R), np.zeros_like(R)
    for i, q in enumerate(r):
        x["raw"][i], x["F"][i], P[i], W[i] = ship(R[i], q[3], q[1], q[0])
    for j, m in enumerate(("E", "U", "C")):
        x["r" + m], x["p" + m], x["w" + m] = R[:, j], P[:, j], W[:, j]
    return x


def storms(d):
    u = np.unique(d); s = np.cumsum(np.r_[0, np.diff(u).astype(int) > 2]); return u, s


def blocks(pool_d, sel_d, by_storm):
    n = pool_d.astype(int)
    if not by_storm:
        return np.unique(n // 7, return_inverse=True)[1]
    u, s = storms(sel_d); u = u.astype(int); i = np.clip(np.searchsorted(u, n), 0, len(u) - 1); j = np.maximum(i - 1, 0)
    return s[np.where(abs(u[i] - n) <= abs(u[j] - n), i, j)]


def terms(x, sel):
    F, S, G, raw, eq = (x[k][sel].sum() for k in ("F", "S", "G", "raw", "eq"))
    top = 0.0
    for l in np.unique(x["l"]):
        a = x["l"] == l; n = int((a & sel).sum())
        if n:
            g = x["G"][a]; top += np.partition(g, len(g) - n)[len(g) - n:].sum()
    with np.errstate(all="ignore"):
        return np.array([np.log(F / S), np.log(G / S), np.log(F / raw), np.log(raw / eq), np.log(eq / top), np.log(top / G), np.log(F / G)])


NAMES = ("TOTAL F/swe", "pillow", "factors", "weights", "size", "placement", "F/gauge")


def budget(x, thr, by_storm=True):
    sel = x["F"] >= thr if thr else np.ones(len(x["F"]), bool)
    if sel.sum() < 8: return None
    t = terms(x, sel); b = blocks(x["d"], x["d"][sel], by_storm and thr > 0); k = b.max() + 1
    rng = np.random.default_rng(20261228); rows = [np.flatnonzero(b == i) for i in range(k)]; B = []
    keys = ("F", "S", "G", "raw", "eq", "l")
    if k > 1:
        for _ in range(NB if len(b) < 3e4 else 500):
            i = np.concatenate([rows[j] for j in rng.integers(0, k, k)]); B.append(terms({q: x[q][i] for q in keys}, sel[i]))
        B = np.array(B); lo, hi = np.nanpercentile(np.where(np.isfinite(B), B, np.nan), [5, 95], axis=0)
    else:
        lo = hi = np.full(len(t), np.nan)
    nd = len(np.unique(x["d"][sel])); ns = len(np.unique(storms(x["d"][sel])[1]))
    return sel, t, lo, hi, nd, ns


def show(x, title):
    x = sub(x, np.isfinite(x["S"]) & np.isfinite(x["G"]))
    if not len(x["F"]): print("\n###", title, ": no rows"); return
    print(f"\n### {title}: {len(x['F'])} rows, {len(np.unique(x['rid']))} resorts, {len(np.unique(x['st']))} stations, {len(np.unique(x['d']))} dates")
    print("| days | rows/dates/storms | F / raw / gauge / swe mean mm | " + " | ".join(NAMES) + " | freq bias (F>=t over gauge>=t) | gauge fell on gauge>=t days: F/gauge |\n|" + "---|" * 12)
    for thr in (0, 25, 50):
        r = budget(x, thr)
        if r is None: print(f"| {thr}+ | {int((x['F'] >= thr).sum())} rows: too few |"); continue
        sel, t, lo, hi, nd, ns = r; o = x["G"] >= max(thr, 1)
        c = " | ".join(f"x{np.exp(a):.2f} ({np.exp(p):.2f}-{np.exp(q):.2f})" for a, p, q in zip(t, lo, hi))
        print(f"| {thr or 'all'} | {sel.sum()}/{nd}/{ns} | {x['F'][sel].mean():.1f} / {x['raw'][sel].mean():.1f} / {x['G'][sel].mean():.1f} / {x['S'][sel].mean():.1f} | {c} | {sel.sum() / max(o.sum(), 1) if thr else float('nan'):.2f} | {x['F'][o].sum() / max(x['G'][o].sum(), 1e-9) if thr else float('nan'):.2f} |")
    for thr in (0, 25, 50):   # excess split by model, exact before the farRules limit
        s = x["F"] >= thr if thr else np.ones(len(x["F"]), bool)
        if s.sum() < 8: continue
        g = x["G"][s]; q = " ; ".join(f"{n} raw {x['r' + m][s].mean():.1f}, weighted excess raw {(x['w' + m][s] * (x['r' + m][s] - g)).mean():+.1f}, factored {(x['p' + m][s] - x['w' + m][s] * g).mean():+.1f}" for m, n in (("E", "ECMWF"), ("U", "GFS"), ("C", "GEM")))
        nog = (x["pE"][s] + x["pU"][s]).sum() / (x["wE"][s] + x["wU"][s]).mean() / g.sum()
        print(f"by model, {thr or 'all'} mm: gauge {g.mean():.1f}, F-gauge {(x['F'][s] - g).mean():+.1f} | {q} | F/gauge without GEM on the same days {nog:.2f}")


def inventory(x):
    print("\n## A. Inventory: rows with all three models and SWE truth, by region, lead and size (rows/dates/storms)")
    print("| region | winter | resorts | leads | all days | F 25+ | F 50+ | gauge 25+ | gauge 50+ |\n|" + "---|" * 9)
    ok = np.isfinite(x["S"])
    n = lambda m: f"{m.sum()}/{len(np.unique(x['d'][m]))}/{len(np.unique(storms(x['d'][m])[1])) if m.any() else 0}"  # noqa: E731
    for g in ("West",) + WESTR + ("Washington", "Canada", "Vermont", "New York"):
        a = ok & (np.isin(x["reg"], WESTR) if g == "West" else x["reg"] == g)
        for sp in ("train", "test", "live"):
            for nm, lm in (("1-3", x["l"] <= 3), ("4", x["l"] == 4), ("5-7", x["l"] >= 5)):
                m = a & (x["sp"] == sp) & lm
                if g not in ("West", "California") and (nm != "1-3"): continue
                if m.any(): print(f"| {g} | {sp} | {len(np.unique(x['rid'][m]))} | {nm} | {n(m)} | {n(m & (x['F'] >= 25))} | {n(m & (x['F'] >= 50))} | {n(m & (x['G'] >= 25))} | {n(m & (x['G'] >= 50))} |")
                elif nm == "1-3" and sp == "test": print(f"| {g} | {sp} | 0 strict |")


def site(x):
    print("\n## C1. Persistent place errors (resort point, grid cell, station height and distance): learned on 2024-25, checked on judged days, leads 1-3")
    y = sub(x, np.isfinite(x["G"]) & (x["l"] <= 3) & np.isin(x["reg"], WESTR)); tr, ju = y["sp"] == "train", y["sp"] != "train"
    ids = [i for i in np.unique(y["rid"]) if (tr & (y["rid"] == i)).sum() > 200 and (ju & (y["rid"] == i)).sum() > 200]
    a = np.array([np.log(y["F"][tr & (y["rid"] == i)].sum() / y["G"][tr & (y["rid"] == i)].sum()) for i in ids]); b = np.array([np.log(y["F"][ju & (y["rid"] == i)].sum() / y["G"][ju & (y["rid"] == i)].sum()) for i in ids])
    dz = np.array([y["dz"][y["rid"] == i][0] for i in ids]); km = np.array([y["km"][y["rid"] == i][0] for i in ids]); reg = [y["reg"][y["rid"] == i][0] for i in ids]; st = [y["st"][y["rid"] == i][0] for i in ids]
    for i in np.argsort(-b): print(f"site {ids[i]} ({reg[i]}, {st[i]}, {km[i]:.0f} km, station {dz[i]:+.0f} m): F/gauge 2024-25 {np.exp(a[i]):.2f}, judged {np.exp(b[i]):.2f}")
    print(f"resorts {len(ids)}: correlation of ln(F/gauge) between winters {np.corrcoef(a, b)[0, 1]:.2f}; spread (sd of ln) {a.std():.2f}, {b.std():.2f}; against station height offset r {np.corrcoef(dz, b)[0, 1]:.2f}, slope per +100 m {np.polyfit(dz, b, 1)[0] * 100:+.3f}; against km r {np.corrcoef(km, b)[0, 1]:.2f}")
    for area, regs in (("West", WESTR), ("California", ("California",))):
        z = sub(y, np.isin(y["reg"], regs) & np.isin(y["rid"], ids)); corr = np.ones(len(z["F"]))
        for i, s in zip(ids, a - np.average(a)): corr[z["rid"] == i] = np.exp(-s)
        ju2 = z["sp"] != "train"
        for t in (0, 25, 50):
            s = ju2 & (z["F"] >= t); s2 = ju2 & (z["F"] * corr >= t)
            print(f"{area} judged, F >= {t}: F/gauge {z['F'][s].sum() / z['G'][s].sum():.3f} -> with last winter's resort factor (same days) {(z['F'] * corr)[s].sum() / z['G'][s].sum():.3f}, (days picked anew) {(z['F'] * corr)[s2].sum() / max(z['G'][s2].sum(), 1e-9):.3f}; mean abs miss {abs(z['F'] - z['G'])[s].mean():.2f} -> {abs(z['F'] * corr - z['G'])[s].mean():.2f}")


def snotel():
    p = f"{arch}/source=snotel/**/*.parquet"
    v = con.execute(f"""SELECT station_id, variable, CAST(CAST(valid_start AS TIMESTAMPTZ) AS DATE) d, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) FROM read_parquet('{p}', union_by_name = true, hive_partitioning = false)
        WHERE kind = 'observation' AND period_label = 'daily' AND variable IN ('swe','precip_accum','snow_depth','temp_max','temp_min') AND value IS NOT NULL AND CAST(CAST(valid_start AS TIMESTAMPTZ) AS DATE) <= DATE '2026-12-26' GROUP BY ALL""").fetchall()
    ser = {}
    for s, var, d, val in v: ser.setdefault((s, var), {})[np.datetime64(d).astype(int)] = val
    loc = {}
    for s, la, lo, e in con.execute(f"SELECT station_id, max(lat), max(lon), max(elevation_m) FROM read_parquet('{p}', union_by_name = true, hive_partitioning = false) WHERE station_id LIKE '%SNTL' GROUP BY 1").fetchall(): loc[s] = (la, lo, e)
    print("\nSNOTEL archive:", len({k[0] for k in ser}), "stations; first day", np.datetime64(int(min(min(z) for z in ser.values())), "D"), "; with coordinates", sum(l[0] is not None for l in loc.values()))
    return ser, loc


def ceiling(ser, loc):
    print("\n## C2. Truth limits: what a PERFECT forecast would look like")
    print("Same station, gauge against pillow (6 winters, raw daily gains, 0 to 150 mm):")
    ids = sorted({k[0] for k in ser})
    gain = {(i, v): {d: z[d + 1] - z[d] for d in z if d + 1 in z} for (i, v), z in ser.items() if v in ("precip_accum", "swe")}
    G, S = [], []
    for i in ids:
        a, b = gain.get((i, "precip_accum"), {}), gain.get((i, "swe"), {})
        for d in a:
            if d in b and 0 <= a[d] <= 150 and b[d] <= 150 and (np.datetime64(int(d), "D").astype("datetime64[M]").astype(int) % 12) in (10, 11, 0, 1, 2, 3): G.append(a[d]); S.append(max(b[d], 0))
    G, S = np.array(G), np.array(S)
    for t in (25, 50): print(f"  gauge >= {t}: n {(G >= t).sum()}, swe/gauge {S[G >= t].sum() / G[G >= t].sum():.2f}; swe >= {t}: n {(S >= t).sum()}, gauge/swe {G[S >= t].sum() / S[S >= t].sum():.2f}; all days swe/gauge {S.sum() / G.sum():.2f}")
    print("Gains over 150 mm in a day (thrown out of the truth), with the other instrument:")
    big = [(np.datetime64(int(d), "D"), i, v, round(g), round(gain.get((i, "swe" if v == "precip_accum" else "precip_accum"), {}).get(d, np.nan)) if d in gain.get((i, "swe" if v == "precip_accum" else "precip_accum"), {}) else None) for (i, v), z in gain.items() for d, g in z.items() if g > 150]
    for b in sorted(big)[:60]: print("  ", *b)
    print(f"  total {len(big)}; days 100 to 150 mm: gauge {(G > 100).sum()}, swe {(S > 100).sum()} of {len(G)}")
    if not any(l[0] is not None for l in loc.values()): print("no coordinates: neighbour test not possible"); return
    print("A second station standing in as a perfect forecast (gauge both sides; long-run ratio between the two removed; both directions):")
    print("| area | km apart | height apart m | pairs | says >= mm | n | dates | storms | fell / said |\n|" + "---|" * 9)
    L = [i for i in ids if loc.get(i, (None,))[0] is not None and (i, "precip_accum") in gain]
    A = []
    for a in L:
        for b in L:
            if a == b: continue
            (la, lo, ea), (lb, lp, eb) = loc[a], loc[b]
            km = 111.2 * np.hypot(la - lb, (lo - lp) * np.cos(np.radians((la + lb) / 2)))
            if km <= 40: A.append((a, b, km, abs((ea or np.nan) - (eb or np.nan))))
    for area, ok in (("West", lambda s: True), ("California+Nevada", lambda s: ":CA:" in s or ":NV:" in s)):
        for k0, k1 in ((0, 12), (12, 25), (25, 40)):
            use = [q for q in A if k0 <= q[2] < k1 and q[3] <= 300 and ok(q[0]) and ok(q[1])]; f, o, dd = [], [], []
            for a, b, _, _ in use:
                x, y = gain[(a, "precip_accum")], gain[(b, "precip_accum")]; ds = [d for d in x if d in y and 0 <= x[d] <= 150 and 0 <= y[d] <= 150]
                if len(ds) < 300: continue
                xa, ya = np.array([x[d] for d in ds]), np.array([y[d] for d in ds]); f.append(xa * ya.sum() / xa.sum()); o.append(ya); dd.append(np.array(ds))
            if not f: print(f"| {area} | {k0}-{k1} | <=300 | 0 |"); continue
            f, o, dd = map(np.concatenate, (f, o, dd))
            for t in (25, 50):
                s = f >= t; print(f"| {area} | {k0}-{k1} | <=300 | {len(use) // 2} | {t} | {s.sum()} | {len(np.unique(dd[s]))} | {len(np.unique(storms(dd[s].astype('datetime64[D]'))[1])) if s.any() else 0} | {o[s].sum() / f[s].sum():.2f} |")


def phase(x, ser):
    print("\n## C3. Rain or snow at the station height: our 2 C rule, before NBM's line and the warm cap. Truth = snow_level_check v2 (gauge 5 mm+; depth rise; station day mean 1 C or more for rain)")
    print("| area | leads | F >= | rows called snow | dates | rain | mixed | no rise but cold | snow | no truth | share of our snow water that was RAIN | plus MIXED at half |\n|" + "---|" * 12)
    y = sub(x, (x["src"] == "snotel") & (x["sp"] != "train") & np.isfinite(x["t"])); n = y["d"].astype(int); cl = np.empty(len(n), object)
    for i in range(len(n)):
        g = lambda v, d: ser.get((y["st"][i], v), {}).get(d)  # noqa: E731
        p0, p1, h0, h1, a, b = g("precip_accum", n[i]), g("precip_accum", n[i] + 1), g("snow_depth", n[i]), g("snow_depth", n[i] + 1), g("temp_max", n[i]), g("temp_min", n[i])
        if None in (p0, p1, h0, h1): continue
        P, H = p1 - p0, h1 - h0
        if P < 5 or P > 150 or abs(H) > 150: continue
        cl[i] = "snow" if H >= max(2, .3 * P) else "mixed" if H > 0 else None if a is None or b is None else "rain" if (a + b) / 2 >= 1 else "cold"
    s = y["t"] - .0065 * y["dz"] <= 2
    for ar, regs in (("West", WESTR), ("California", ("California",)), ("Utah", ("Utah",))):
        for nm, lm in (("1-3", y["l"] <= 3), ("4", y["l"] == 4)):
            for t in (10, 25, 50):
                m = np.isin(y["reg"], regs) & lm & s & (y["F"] >= t)
                if m.sum() < 8: continue
                c = {k: y["F"][m & (cl == k)].sum() for k in ("rain", "mixed", "cold", "snow")}; k = sum(c.values()); q = {z: int((m & (cl == z)).sum()) for z in c}
                print(f"| {ar} | {nm} | {t} | {m.sum()} | {len(np.unique(y['d'][m]))} | {q['rain']} | {q['mixed']} | {q['cold']} | {q['snow']} | {sum(cl[m] == None)} | {c['rain'] / k:.2f} | {(c['rain'] + c['mixed'] / 2) / k:.2f} |")  # noqa: E711


def totals(x):
    print("\n## C4. Adding days up: totals from one issue, against gauge totals. Threshold is per day on average")
    print("| area | winters | days | mean per day >= | totals | issues | storms | F / gauge | F / swe | gauge reached F | F above every total the station has had in the period (rows used) |\n|" + "---|" * 11)
    k = {(a, int(b), int(c)): i for i, (a, b, c) in enumerate(zip(x["rid"], x["d"].astype(int), x["l"]))}
    for ar, regs in (("West", WESTR), ("California", ("California",))):
        for sps, L in ((("test", "live"), (1, 2, 3)), (("test", "live"), (1, 2, 3, 4)), (("live",), (1, 2, 3, 4, 5)), (("live",), (1, 2, 3, 4, 5, 6, 7))):
            rows = []
            for i in np.flatnonzero((x["l"] == 1) & np.isin(x["reg"], regs) & np.isin(x["sp"], sps)):
                js = [k.get((x["rid"][i], int(x["d"][i].astype(int)) + l - 1, l)) for l in L]
                if None in js: continue
                js = np.array(js)
                if np.isfinite(x["G"][js]).all() and np.isfinite(x["S"][js]).all(): rows.append((x["d"][i], x["F"][js].sum(), x["G"][js].sum(), x["S"][js].sum(), x["rid"][i]))
            d, F, G, S = (np.array([r[j] for r in rows]) for j in range(4))
            for t in (0, 25, 40):
                m = F >= t * len(L)
                if m.sum() < 5: print(f"| {ar} | {'+'.join(sps)} | {len(L)} | {t} | {m.sum()} |"); continue
                print(f"| {ar} | {'+'.join(sps)} | {len(L)} | {t} | {m.sum()} | {len(np.unique(d[m]))} | {len(np.unique(storms(d[m])[1]))} | {F[m].sum() / G[m].sum():.2f} | {F[m].sum() / S[m].sum():.2f} | {(G[m] >= F[m]).mean():.0%} | max F {F.max():.0f}, max gauge {G.max():.0f} |")


def records(x, ser):
    print("\n## D. Largest gains on record in our archive (2020-21 on, winters only), mm, by period length, gauge / swe; for the alarm")
    st = {r: s for r, s, g in zip(x["rid"], x["st"], x["reg"]) if g in ("California", "Nevada")}
    for r, s in sorted(st.items()):
        o = []
        for n in (1, 2, 3, 5, 7):
            q = []
            for v in ("precip_accum", "swe"):
                z = ser.get((s, v), {}); q.append(max((z[d + n] - z[d] for d in z if d + n in z and z[d + n] - z[d] <= 150 * n), default=np.nan))
            o.append(f"{n}d {q[0]:.0f}/{q[1]:.0f}")
        print(f"record {r} {s}: " + ", ".join(o))


def missing(x):
    print("\n## C5. Truth missing on big forecast days (judged, West)")
    for t in (0, 25, 50, 100):
        m = np.isin(x["reg"], WESTR) & (x["sp"] != "train") & (x["F"] >= t)
        if m.any(): print(f"F >= {t}: rows {m.sum()}, no swe {(m & ~np.isfinite(x['S'])).sum()}, no gauge {(m & ~np.isfinite(x['G'])).sum()}, fault flag {(m & x['flag']).sum()}; mean F with swe {x['F'][m & np.isfinite(x['S'])].mean():.1f}, without {x['F'][m & ~np.isfinite(x['S'])].mean() if (m & ~np.isfinite(x['S'])).any() else float('nan'):.1f}")


def boards():
    print("\n## C6. Independent water truth: CoCoRaHS gauges, own 24 h window, leads 1-3 (each station-window-lead once). Water only for 2025-26 and this season")
    r = con.execute(f"""SELECT resort_id, region, station_id, elev_class, we, split, lead_day, any_value(obs), {', '.join(f"max(fc) FILTER (split_part(source_label, ':', 2) = '{m}')" for m in M)} FROM read_parquet('{wpairs}')
        WHERE truth_source = 'cocorahs' AND space = 'liquid' AND source = 'open-meteo-previous-runs' AND NOT paid AND lead_day BETWEEN 1 AND 3 AND CAST(we AS DATE) <= DATE '2026-12-25' GROUP BY ALL""").fetchall()
    out, seen = [], set()
    for q in sorted(r, key=lambda q: (q[2], str(q[4]), q[6], q[0])):
        if None in q[8:11] or (q[2], q[4], q[6]) in seen: continue
        seen.add((q[2], q[4], q[6])); raw, F, _, _ = ship(np.array(q[8:11], float), int(q[6]), q[1], q[0]); out.append((q[1], q[2], q[3], np.datetime64(q[4].date()), q[5], raw, F, q[7]))
    c = list(zip(*out)); reg, st, ec, d, sp, raw, F, O = (np.array(v) for v in c)
    print("| area | height class | winters | F >= | rows/dates/storms | stations | F / gauge (90% by storm) | raw / gauge |\n|" + "---|" * 8)
    for ar, regs in (("California+Nevada", ("California", "Nevada")), ("Rockies", ("Utah", "Colorado", "Wyoming", "Idaho", "Montana", "New Mexico")), ("Northeast", ("Vermont", "New York")), ("Washington+Oregon", ("Washington", "Oregon"))):
        for cl in (("slope", "upper"), ("base", "valley")):
            for w, ws in (("judged", ("test", "live")), ("2024-25", ("train",))):
                for t in (0, 25, 50):
                    m = np.isin(reg, regs) & np.isin(ec, cl) & np.isin(sp, ws) & (F >= t)
                    if m.sum() < 8: continue
                    b = blocks(d[m], d[m], t > 0); k = b.max() + 1; f, o = np.bincount(b, F[m], k), np.bincount(b, O[m], k); i = np.random.default_rng(1).integers(0, k, (NB, k)); v = f[i].sum(1) / np.maximum(o[i].sum(1), 1e-9)
                    print(f"| {ar} | {'/'.join(cl)} | {w} | {t} | {m.sum()}/{len(np.unique(d[m]))}/{len(np.unique(storms(d[m])[1]))} | {len(np.unique(st[m]))} | {F[m].sum() / O[m].sum():.2f} ({np.percentile(v, 5):.2f}-{np.percentile(v, 95):.2f}) | {raw[m].sum() / O[m].sum():.2f} |")


def snow_2425():
    print("\n## C7. Snow chain on boards, WINTER 2024-25 ONLY (the ratio line was fitted on it, so this is in-sample): cm called / cm on the board, split into water and centimetres per water")
    e = {z["id"]: slr["regions"][slr["region_of"][z["id"]]] if slr["regions"].get(slr["region_of"].get(z["id"]), {}).get("promoted") else slr for z in RZ}
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)"); con.executemany("INSERT INTO rz VALUES (?,?)", [(z["id"], z["tz"]) for z in RZ])
    r = con.execute(f"""WITH o AS (SELECT DISTINCT resort_id, region, station_id, elev_class, coalesce(delev_mid,0) dz, ws, we, space, obs FROM read_parquet('{wpairs}') WHERE truth_source = 'cocorahs' AND split = 'train'),
        b AS (SELECT l.*, s.obs snow, CAST(timezone(z.tz, l.ws + (l.we - l.ws) / 2) AS DATE) d FROM o l JOIN o s ON l.space = 'liquid' AND s.space = 'snow' AND l.resort_id = s.resort_id AND l.station_id = s.station_id AND l.ws = s.ws AND l.we = s.we JOIN rz z ON z.resort_id = l.resort_id),
        f AS (SELECT DISTINCT resort_id, station_id, ws, we, split_part(source_label, ':', 2) m, source_label, issue_key, lead_day l, fc FROM read_parquet('{wpairs}') WHERE truth_source = 'cocorahs' AND split = 'train' AND space = 'liquid' AND source = 'open-meteo-previous-runs' AND lead_day BETWEEN 1 AND 3),
        t AS (SELECT resort_id, source_label, issue_key, local_date d, avg(fc_temp_c) t FROM read_parquet('{pairs}') WHERE split = 'train' AND source = 'open-meteo-previous-runs' AND space = 'liquid' AND tier = 'mid' AND fc_temp_c IS NOT NULL GROUP BY ALL)
        SELECT b.resort_id, any_value(b.region), b.station_id, any_value(b.elev_class), any_value(b.dz), b.we, any_value(b.d), any_value(b.obs), any_value(b.snow), f.l, {', '.join(f"max(f.fc) FILTER (f.m = '{m}')" for m in M)}, avg(t.t)
        FROM b JOIN f USING (resort_id, station_id, ws, we) JOIN t ON t.resort_id = b.resort_id AND t.source_label = f.source_label AND t.issue_key = f.issue_key AND t.d = b.d GROUP BY b.resort_id, b.station_id, b.we, f.l""").fetchall()
    out, seen = [], set()
    w0 = slr["warm"]
    for q in sorted(r, key=lambda q: (q[2], str(q[5]), q[9], q[0])):
        if None in q[10:13] or (q[2], q[5], q[9]) in seen: continue
        seen.add((q[2], q[5], q[9])); _, F, _, _ = ship(np.array(q[10:13], float), int(q[9]), q[1], q[0]); T = q[13] - .0065 * q[4]; L = e[q[0]]
        ratio = 0 if T > 2 else min(np.clip(L["a"] + L["b"] * T, *slr["clamp"]), np.interp(T, w0["t"], w0["r"]) if T >= w0["t"][0] else 99)
        out.append((q[1], q[3], q[2], q[6], F, q[7], F * ratio / 10, q[8], T))
    c = list(zip(*out)); reg, ec, st, d, F, O, Fc, Oc, T = (np.array(v) for v in c); d = d.astype("datetime64[D]")
    print("| area | F >= | rows/dates/storms | stations | cm called / board (90% by storm) | water called / gauge | cm per water called / measured | share of our cm on boards with under 1 cm per 10 mm | same cm-per-water, T <= 0 and snow only |\n|" + "---|" * 9)
    for ar, regs in (("California+Nevada", ("California", "Nevada")), ("West", WESTR + ("Washington",)), ("Northeast", ("Vermont", "New York"))):
        for t in (0, 25, 50):
            m = np.isin(reg, regs) & (F >= t) & np.isin(ec, ("slope", "upper", "base"))
            if m.sum() < 8: continue
            b = blocks(d[m], d[m], t > 0); k = b.max() + 1; f, o = np.bincount(b, Fc[m], k), np.bincount(b, Oc[m], k); i = np.random.default_rng(1).integers(0, k, (NB, k)); v = f[i].sum(1) / np.maximum(o[i].sum(1), 1e-9)
            A, W = Fc[m].sum() / Oc[m].sum(), F[m].sum() / O[m].sum(); rr = m & (Oc < O / 10) & (O >= 2.5); s = m & (T <= 0) & (Oc > 0) & (O >= 2.5)
            print(f"| {ar} | {t} | {m.sum()}/{len(np.unique(d[m]))}/{len(np.unique(storms(d[m])[1]))} | {len(np.unique(st[m]))} | {A:.2f} ({np.percentile(v, 5):.2f}-{np.percentile(v, 95):.2f}) | {W:.2f} | {A / W:.2f} | {Fc[rr].sum() / max(Fc[m].sum(), 1e-9):.2f} | {(Fc[s].sum() / F[s].sum()) / (Oc[s].sum() / O[s].sum()) if s.sum() > 5 else float('nan'):.2f} (n {s.sum()}) |")


def storm_table(x):
    print("\n## California, judged, leads 1-3, F 50+: each storm: dates, rows, resorts, F / raw / gauge / swe mean mm")
    y = sub(x, (x["reg"] == "California") & (x["sp"] != "train") & (x["l"] <= 3) & (x["F"] >= 50) & np.isfinite(x["G"]) & np.isfinite(x["S"])); u, s = storms(y["d"]); sid = s[np.searchsorted(u, y["d"])]
    for k in np.unique(sid):
        z = sub(y, sid == k); print(f"  {z['d'].min()}..{z['d'].max()} {len(z['F'])} rows {len(np.unique(z['rid']))} resorts: {z['F'].mean():.0f} / {z['raw'].mean():.0f} / {z['G'].mean():.0f} / {z['S'].mean():.0f}")


x = load(); print("rows", len(x["F"]), x["d"].min(), "to", x["d"].max(), "truth", dict(zip(*[v.tolist() for v in np.unique(x["src"], return_counts=True)])))
inventory(x)
print("\n## B. The water budget. x1.00 = no error; the five middle columns multiply to TOTAL")
W, C, ju, lv, tr = np.isin(x["reg"], WESTR), x["reg"] == "California", x["sp"] != "train", x["sp"] == "live", x["sp"] == "train"
sound = (x["l"] == 4) & ju | (x["l"] >= 5) & lv
for a, m in (("West", W), ("California", C)):
    show(sub(x, m & ju & (x["l"] <= 3)), f"{a}, judged, leads 1-3"); show(sub(x, m & sound), f"{a}, leads 4-7 (lead 4 judged, 5-7 this season)")
    show(sub(x, m & (x["sp"] == "test") & (x["l"] <= 3)), f"{a}, 2025-26 only, leads 1-3"); show(sub(x, m & lv & (x["l"] <= 3)), f"{a}, this season only, leads 1-3"); show(sub(x, m & tr & (x["l"] <= 3)), f"{a}, 2024-25 (factors fitted here), leads 1-3")
for l in (1, 2, 3): show(sub(x, C & ju & (x["l"] == l)), f"California, judged, lead {l}")
for n, g in (("Utah", ("Utah",)), ("Colorado", ("Colorado",)), ("Wyoming", ("Wyoming",)), ("Oregon", ("Oregon",)), ("Idaho+Montana", ("Idaho", "Montana")), ("New Mexico", ("New Mexico",)), ("Nevada", ("Nevada",)), ("Canada (BC pillows)", ("Canada",))):
    show(sub(x, np.isin(x["reg"], g) & ju & (x["l"] <= 3)), f"{n}, judged, leads 1-3")
show(sub(x, W & (x["rid"] != "grand-targhee") & ju & (x["l"] <= 3)), "West without Grand Targhee, judged, leads 1-3")
storm_table(x); site(x); missing(x)
ser, loc = snotel(); ceiling(ser, loc); phase(x, ser); totals(x); records(x, ser); boards(); snow_2425()
