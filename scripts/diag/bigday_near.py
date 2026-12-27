#!/usr/bin/env python3
"""Read-only replay of claude/prereg-bigday-near-2026-12-27.md (rule written and pushed first). Never merge. Public sources only.
    python3 scripts/diag/bigday_near.py <pairs.parquet>"""
import json
import sys
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
BIG, SEED, N_BOOT = 25.0, 20261224, 2000
JUDGED = {"test": "2025-26", "live": "2026-27"}


def rows(pairs):
    blend = json.loads((ROOT / "public/blend.json").read_text())
    one = set(json.loads((ROOT / "public/blend-factor-overrides.json").read_text())["waterFactorOne"])
    con = duckdb.connect()
    r = con.execute(f"""SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date, lead_day AS lead, split,
          any_value(fc_amount) AS fc, any_value(obs) AS obs FROM read_parquet('{pairs}')
        WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid'
          AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 3 AND split IN ('train', 'test', 'live')
          AND region <> 'Washington' AND local_date - CAST(lead_day AS INTEGER) <= DATE '2026-12-24' GROUP BY ALL""").fetchall()
    days = {}
    for m, reg, rid, d, l, sp, fc, obs in r:
        days.setdefault((rid, d, int(l)), (reg, sp, obs, {}))[3][m] = fc
    out = []
    for (rid, d, l), (reg, sp, obs, ms) in sorted(days.items()):
        w = blend["weights"][str(l)]
        if set(ms) != set(w) or len(w) != 3:
            continue
        s = sum(w.values())
        f = {m: 1.0 if rid in one else blend["factors"].get(f"{m}|{l}|{reg}", blend["pooled_factors"].get(f"{m}|{l}", 1.0)) for m in w}
        raw, v1 = sum(w[m] * ms[m] for m in w) / s, sum(w[m] * ms[m] * f[m] for m in w) / s
        out.append((rid, reg, d, l, sp, obs, raw, v1, raw + (v1 - raw) * BIG / raw if raw > BIG else v1))
    c = list(zip(*out))
    k = ("resort", "region", "date", "lead", "split")
    x = {n: np.array(c[i]) for i, n in enumerate(k)}
    x["date"] = np.array(c[2], "datetime64[D]")
    for i, n in enumerate(("obs", "raw", "v1", "L")):
        x[n] = np.array(c[5 + i], float)
    return x


def sub(x, m):
    return {k: v[m] for k, v in x.items()}


def boot(dates, fn, *cols):
    day, best = dates.astype(int), None
    for n in (7, 3):
        _, inv = np.unique(day // n, return_inverse=True)
        k = inv.max() + 1
        idx = np.random.default_rng(SEED).integers(0, k, (N_BOOT, k))
        with np.errstate(all="ignore"):
            v = fn(*[np.bincount(inv, c.astype(float), k)[idx].sum(1) for c in cols])
        v = v[np.isfinite(v)]
        r = np.percentile(v, [5, 95]) if len(v) else np.array([-np.inf, np.inf])
        if best is None or r[1] - r[0] > best[1] - best[0]:
            best = r
    return best


def storms(dates):
    d = np.unique(dates)
    return d, np.cumsum(np.r_[0, np.diff(d).astype(int) > 2]) if len(d) else np.array([])


def csi(h, f, o):
    return h / (f + o - h)


def yes(x, a, t):
    e, f = x["obs"] >= t, x[a] >= t
    h, n, o = (e & f).sum(), f.sum(), e.sum()
    with np.errstate(all="ignore"):
        return dict(ev=int(o), dates=len(np.unique(x["date"][e])), pod=h / o, far=1 - h / n if n else np.nan, csi=csi(h, n, o), fb=n / o, brier=(e != f).mean())


aln = lambda f, o: abs(np.log(f / o))  # noqa: E731


def acted(x):
    return (x["raw"] > BIG) & (np.abs(x["L"] - x["v1"]) >= 1)


def dmiss(x, p):
    return np.abs(x["L"] - x["obs"]) ** p - np.abs(x["v1"] - x["obs"]) ** p


def show(x, title, ts=(10., 20., 40., 60., 80.)):
    print(f"\n### {title}: {len(x['obs'])} rows, {len(np.unique(x['date']))} dates, {len(np.unique(x['resort']))} resorts; volume v1 {x['v1'].sum() / x['obs'].sum():.3f}, L {x['L'].sum() / x['obs'].sum():.3f}, unfactored {x['raw'].sum() / x['obs'].sum():.3f}")
    print("| >= mm | events (dates) | POD v1 > L | FAR | CSI | freq bias | Brier | CSI change (90%) |\n|---|---|---|---|---|---|---|---|")
    for t in ts:
        a, b = yes(x, "v1", t), yes(x, "L", t)
        if not a["ev"]:
            print(f"| {t:g} | 0 |"); continue
        e, f, g = x["obs"] >= t, x["L"] >= t, x["v1"] >= t
        r = boot(x["date"], lambda hf, ff, hg, fg, o: csi(hf, ff, o) - csi(hg, fg, o), f & e, f, g & e, g, e)
        print(f"| {t:g} | {a['ev']} ({a['dates']}) | " + " | ".join(f"{a[k]:.3f} > {b[k]:.3f}" for k in ("pod", "far", "csi", "fb", "brier")) + f" | {b['csi'] - a['csi']:+.4f} ({r[0]:+.4f} to {r[1]:+.4f}) |")
    y = sub(x, acted(x))
    n = len(y["obs"])
    if n < 5:
        print("acted days:", n); return
    d, s = storms(y["date"])
    rr = {a: boot(y["date"], lambda o, f: o / f, y["obs"], y[a]) for a in ("v1", "L")}
    m = boot(y["date"], lambda a, k: a / k, dmiss(y, 1), np.ones(n))
    q = boot(y["date"], lambda a, k: a / k, dmiss(y, 2), np.ones(n))
    print(f"acted days: {n} rows, {len(d)} dates, {s[-1] + 1} storms; mean mm fell {y['obs'].mean():.1f}, v1 {y['v1'].mean():.1f}, L {y['L'].mean():.1f}, unfactored {y['raw'].mean():.1f}; "
          f"fell/v1 {y['obs'].sum() / y['v1'].sum():.3f} ({rr['v1'][0]:.2f} to {rr['v1'][1]:.2f}), fell/L {y['obs'].sum() / y['L'].sum():.3f} ({rr['L'][0]:.2f} to {rr['L'][1]:.2f}); "
          f"abs miss change {dmiss(y, 1).mean():+.2f} mm ({m[0]:+.2f} to {m[1]:+.2f}); squared {dmiss(y, 2).mean():+.1f} ({q[0]:+.1f} to {q[1]:+.1f}); reached v1 {(y['obs'] >= y['v1']).mean():.0%}")
    se, ef = (m[1] - m[0]) / 3.29, abs(dmiss(y, 1).mean())
    print(f"dates needed for 80% power on the abs miss at this effect: {len(d) * (2.49 * se / max(ef, 1e-9)) ** 2:.0f}")
    z = sub(x, x["obs"] >= 40)
    if len(z["obs"]):
        print(f"days that measured 40 mm+: {len(z['obs'])} rows, {len(np.unique(z['date']))} dates; fell {z['obs'].mean():.1f}, v1 {z['v1'].mean():.1f}, L {z['L'].mean():.1f}")


def main(pairs):
    x = rows(pairs)
    j = sub(x, np.isin(x["split"], list(JUDGED)))
    print("latest valid day", x["date"].max(), "| regions", *np.unique(x["region"]))
    show(j, "JUDGED (2025-26 + this season), leads 1-3")
    for l in (1, 2, 3):
        show(sub(j, j["lead"] == l), f"judged, lead {l}")
    for s, n in JUDGED.items():
        show(sub(j, j["split"] == s), f"{n}, leads 1-3")
    for g in ("California", "Nevada", "Utah"):
        show(sub(j, j["region"] == g), f"judged, {g}, leads 1-3")
    show(sub(x, x["split"] == "train"), "2024-25 (factors fitted here, not judged)")

    res = []
    def line(n, ok, txt):
        res.append((n, bool(ok))); print(f"{'ok  ' if ok else 'FAIL'} line {n}: {txt}")
    print("\n## THE RULE")
    A = sub(j, acted(j)); d, s = storms(A["date"]); by = {l: sub(j, j["lead"] == l) for l in (1, 2, 3)}; ab = {l: sub(A, A["lead"] == l) for l in by}
    nd = {l: len(np.unique(v["date"])) for l, v in ab.items()}
    ns = int(s[-1] + 1) if len(s) else 0
    line(1, len(d) >= 30 and ns >= 12 and min(nd.values()) >= 20, f"{len(d)} dates, {ns} storms, dates by lead {nd}")
    if not len(d) or not min(nd.values()):
        print("VERDICT: NOT ENOUGH DATA"); return
    r = boot(A["date"], lambda a, k: a / k, dmiss(A, 1), np.ones(len(A["obs"])))
    sq = {l: dmiss(v, 2).mean() for l, v in ab.items()}
    line(2, dmiss(A, 1).mean() < 0 and r[1] < 0 and dmiss(A, 2).mean() < 0 and max(sq.values()) < 0, f"abs miss {dmiss(A, 1).mean():+.2f} ({r[0]:+.2f} to {r[1]:+.2f}); squared {dmiss(A, 2).mean():+.1f}, by lead " + str({l: round(float(v), 1) for l, v in sq.items()}))
    vr = lambda y: aln(y["L"].sum(), y["obs"].sum()) - aln(y["v1"].sum(), y["obs"].sum())  # noqa: E731
    g = {l: vr(v) for l, v in ab.items()}
    line(3, vr(A) < 0 and max(g.values()) < 0, f"acted-day bias change {vr(A):+.3f}, by lead " + str({l: round(float(v), 3) for l, v in g.items()}))
    g = {l: vr(v) for l, v in by.items()}
    line(4, vr(j) <= 0 and max(g.values()) <= .02, f"all-day volume change {vr(j):+.4f}, by lead " + str({l: round(float(v), 4) for l, v in g.items()}))
    bad = []
    for l, y in by.items():
        for t in (10., 20., 40.):
            a, b = yes(y, "v1", t), yes(y, "L", t)
            if b["csi"] - a["csi"] < -.01 or b["pod"] - a["pod"] < -.05 or b["far"] - a["far"] > .01:
                bad.append(f"lead {l} at {t:g}: CSI {b['csi'] - a['csi']:+.3f}, POD {b['pod'] - a['pod']:+.3f}, FAR {b['far'] - a['far']:+.3f}")
    line(5, not bad, "; ".join(bad) or "all nine cells inside the limits")
    bad, b7 = [], []
    for t in (10., 20., 40.):
        a, b = yes(j, "v1", t), yes(j, "L", t)
        e, f, g0 = j["obs"] >= t, j["L"] >= t, j["v1"] >= t
        r = boot(j["date"], lambda hf, ff, hg, fg, o: csi(hf, ff, o) - csi(hg, fg, o), f & e, f, g0 & e, g0, e)
        if r[0] <= -.02 or b["pod"] - a["pod"] < -.03:
            bad.append(f"{t:g} mm: CSI low end {r[0]:+.4f}, POD {b['pod'] - a['pod']:+.3f}")
        for n, y, lim in (("pooled", j, .02), *((f"lead {l}", v, .05) for l, v in by.items())):
            p, q = yes(y, "v1", t)["fb"], yes(y, "L", t)["fb"]
            if aln(q, 1) - aln(p, 1) > lim:
                b7.append(f"{n} at {t:g}: bias {p:.3f} > {q:.3f}")
    line(6, not bad, "; ".join(bad) or "inside the limits")
    line(7, not b7, "; ".join(b7) or "inside the limits")
    wet = j["v1"] >= 10
    c = 1 - (j["v1"].sum() - j["L"].sum()) / j["v1"][wet].sum()
    P = np.where(wet, j["v1"] * c, j["v1"])
    ms = {n: ((v - j["obs"]) ** 2).mean() for n, v in (("v1", j["v1"]), ("L", j["L"]), ("P", P))}
    line(8, ms["L"] <= ms["P"], f"squared miss, all days: v1 {ms['v1']:.2f}, L {ms['L']:.2f}, placebo x{c:.4f} {ms['P']:.2f}")
    sid = s[np.searchsorted(d, A["date"])]
    parts = {n: A["split"] == k for k, n in JUDGED.items()} | {f"without storm {d[s == i][0]}..{d[s == i][-1]}": sid != i for i in range(ns)}
    bad = [f"{n}: abs {dmiss(sub(A, m), 1).mean():+.2f}, squared {dmiss(sub(A, m), 2).mean():+.1f}" for n, m in parts.items() if not m.any() or dmiss(sub(A, m), 1).mean() >= 0 or dmiss(sub(A, m), 2).mean() >= 0]
    line(9, not bad, "; ".join(bad) or f"sign kept in both winters and without any one of {ns} storms")
    print("VERDICT:", "NOT ENOUGH DATA" if not res[0][1] else "PASS" if all(o for _, o in res) else "FAIL on line(s) " + ", ".join(str(n) for n, o in res if not o))
    print("\n## Storms with acted days (judged): dates, rows, mean fell / v1 / L")
    for i in range(ns):
        y = sub(A, sid == i)
        print(f"{d[s == i][0]}..{d[s == i][-1]} {len(y['obs'])} rows, {len(np.unique(y['resort']))} resorts: {y['obs'].mean():.1f} / {y['v1'].mean():.1f} / {y['L'].mean():.1f}")


if __name__ == "__main__":
    main(sys.argv[1])
