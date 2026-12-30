#!/usr/bin/env python3
"""Whistler water against the ECCC gauge WHISTLER ROUNDHOUSE (1108906, 1835 m), winters 2024-25 and 2025-26.

    python3 scripts/diag/whistler_roundhouse.py counts <eccc_pairs.parquet> <eccc_truth.parquet> <outDir>
    python3 scripts/diag/whistler_roundhouse.py score  <eccc_pairs.parquet> <eccc_truth.parquet> <outDir>

Rules: claude/prereg-whistler-roundhouse-2026-12-30.md (test `whistler-roundhouse` in claude/test-plans.json). Report only.
counts prints days, gaps and forecast water, never a gauge amount or anything computed from one. score refuses unless the test is bound and
this file and the plan still match the hashes in the list. Public models and public truth only.
"""
from __future__ import annotations

import hashlib
import json
import math
import sys
from pathlib import Path
from statistics import NormalDist

import duckdb
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
TEST_ID = "whistler-roundhouse"
RESORT, STATION = "whistler", "1108906"
WINTERS = {2024: "2024-25", 2025: "2025-26"}
OM = {"ecmwf_ifs025": "ECMWF", "gem_seamless": "GEM", "gfs_seamless": "GFS"}
OTHER = {"nbm": "NBM", "noaa-hrrr": "HRRR", "msc-hrdps": "HRDPS"}
SHIPPED, CANADA, CANADA_FAR = "blend x1.0", "blend Canada", "blend Canada + far rules"
GROUPS = {"1-3": (1, 2, 3), "4": (4,), "5-7": (5, 6, 7)}
THRESHOLDS = (2.5, 10.0, 20.0)
MAIN_GROUP, MAIN_MM = "1-3", 10.0
STORM_MM, STORM_GAP, BLOCK_DAYS = 10.0, 2, 7
CONF, DRAWS, SEED = 0.95, 4000, 20261230
MIN_DAYS, MIN_EVENTS, MIN_STORMS = 60, 20, 8      # per winter, in station-days and storms, never lead-day rows
UNDERCATCH = (1.25, 1.5, 2.0)                     # 20%, 33% and 50% of the snow missed
FAR_LEADS, FAR_USE, BIG_LEADS, BIG_MM = (5, 6, 7), 4, (4, 5, 6, 7), 25.0


# ---------------- data
def forecasts(pairs: Path, blend: dict) -> pd.DataFrame:
    """One row per local date x lead: raw models, and the blends where all three Open-Meteo models are there."""
    names = ", ".join(f"'{s}'" for s in ("open-meteo-previous-runs", *OTHER))
    d = duckdb.connect().execute(f"""
        SELECT source, model, lead_day AS lead, CAST(local_date AS DATE) AS date, avg(fc_amount) AS fc FROM read_parquet('{pairs}')
        WHERE resort_id = '{RESORT}' AND source IN ({names}) AND lead_day BETWEEN 1 AND 7 AND fc_amount IS NOT NULL
        GROUP BY ALL""").fetchdf()
    d["name"] = np.where(d.source == "open-meteo-previous-runs", d.model.map(OM), d.source.map(OTHER))
    w = d.dropna(subset="name").pivot_table(index=["date", "lead"], columns="name", values="fc", aggfunc="mean").reset_index()
    for n in (*OM.values(), *OTHER.values()):
        if n not in w:
            w[n] = np.nan
    return add_blends(w, blend)


def add_blends(w: pd.DataFrame, blend: dict) -> pd.DataFrame:
    def mix(factor) -> np.ndarray:
        out = np.full(len(w), np.nan)
        for lead in range(1, 8):
            at, wt = (w.lead == lead).to_numpy(), blend["weights"][str(lead)]
            out[at] = sum(wt[m] * factor(m, lead) * w.loc[at, n] for m, n in OM.items()) / sum(wt[m] for m in OM)
        return out

    canada = lambda m, lead: blend["factors"][f"{m}|{lead}|Canada"]
    far = mix(lambda m, lead: canada(m, FAR_USE if m == "gfs_seamless" and lead in FAR_LEADS else lead))
    raw = mix(lambda m, lead: 1.0)
    big = w.lead.isin(BIG_LEADS).to_numpy() & (raw > BIG_MM)
    far[big] = (raw + (far - raw) * BIG_MM / np.where(raw > 0, raw, 1))[big]
    w[SHIPPED], w[CANADA], w[CANADA_FAR] = raw, mix(canada), far
    return w


def gauge(truth: Path) -> pd.DataFrame:
    """Every usable gauge day (verify has already dropped flags A, F, E, L, M). after_gap = the day before is not in the file."""
    d = duckdb.connect().execute(f"""SELECT CAST(local_date AS DATE) AS date, any_value(obs) AS obs, count(*) AS n, count(flag) AS flagged
        FROM read_parquet('{truth}') WHERE resort_id = '{RESORT}' AND station_id = '{STATION}' AND obs IS NOT NULL GROUP BY 1 ORDER BY 1""").fetchdf()
    if (d.n > 1).any():
        raise SystemExit("two readings for one gauge day")
    d["date"] = pd.to_datetime(d.date)
    d["after_gap"] = d.date.diff().dt.days.ne(1)
    return d


def winter(date: pd.Series) -> pd.Series:
    y = date.dt.year.where(date.dt.month >= 7, date.dt.year - 1)
    return y.where(date.dt.month.isin([11, 12, 1, 2, 3, 4]) & y.isin(WINTERS))


def join(fc: pd.DataFrame, g: pd.DataFrame, *, keep_after_gap=False, shift=0, times=1.0) -> pd.DataFrame:
    """Scored rows. shift: truth for day D is the gauge's day D + shift."""
    t = g if keep_after_gap else g[~g.after_gap]
    t = pd.DataFrame({"date": t.date - pd.Timedelta(days=shift), "obs": t.obs * times})
    d = fc.assign(date=pd.to_datetime(fc.date)).merge(t, on="date")
    d["winter"] = winter(d.date)
    return d.dropna(subset=["winter", SHIPPED]).reset_index(drop=True)


# ---------------- independent samples and ranges
def daynum(date: pd.Series) -> np.ndarray:
    return (date - pd.Timestamp("2024-07-01")).dt.days.to_numpy()


def storms(d: pd.DataFrame) -> dict[int, int]:
    """Day number -> storm. A storm: gauge days of 10 mm or more, at most 2 days apart. Every other day joins the nearest storm of its winter."""
    day, out, k = pd.Series(d.obs.to_numpy(), index=daynum(d.date)).groupby(level=0).first(), {}, 0
    win = pd.Series(d.winter.to_numpy(), index=daynum(d.date)).groupby(level=0).first()
    for y in sorted(win.unique()):
        wet = [n for n in day.index if win[n] == y and day[n] >= STORM_MM]
        ids = {}
        for a, n in enumerate(wet):
            k += a == 0 or n - wet[a - 1] > STORM_GAP
            ids[n] = k
        for n in day.index[win == y]:
            out[n] = ids[min(wet, key=lambda q: (abs(q - n), q))] if wet else k + 1
        k += not wet
    return out


def t_quantile(q: float, df: int) -> float:
    c = math.exp(math.lgamma((df + 1) / 2) - math.lgamma(df / 2)) / math.sqrt(df * math.pi)

    def cdf(x):
        g = np.linspace(0, x, 4001)
        y = c * (1 + g * g / df) ** (-(df + 1) / 2)
        return 0.5 + float((y[0] + y[-1] + 4 * y[1:-1:2].sum() + 2 * y[2:-1:2].sum()) * (g[1] - g[0]) / 3)
    lo, hi = 0.0, 700.0
    for _ in range(60):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if cdf(mid) < q else (lo, mid)
    return hi


def spread(d: pd.DataFrame, num: list, den: list, storm: dict) -> tuple:
    """Range of num0/den0 (- num1/den1): the wider, on each side, of 7-day date blocks and whole storms, both widened for few groups (Student t)."""
    ratio = lambda n, m: n[0] / m[0] - (n[1] / m[1] if len(n) > 1 else 0)
    if any(m.sum() <= 0 for m in den):
        return None, None, None
    pt = float(ratio([x.sum() for x in num], [x.sum() for x in den]))
    los, his, a = [], [], (1 - CONF) / 2
    for grp in (daynum(d.date) // BLOCK_DAYS, np.array([storm[n] for n in daynum(d.date)])):
        _, b = np.unique(grp, return_inverse=True)
        k = b.max() + 1
        if k < 3:
            return pt, None, None
        w = np.random.default_rng(SEED).multinomial(k, np.full(k, 1 / k), DRAWS)
        n, m = ([w @ np.bincount(b, x, k) for x in v] for v in (num, den))
        ok = np.all([x > 0 for x in m], axis=0)
        if ok.mean() < 0.95:
            return pt, None, None
        lo, hi = np.quantile(ratio([x[ok] for x in n], [x[ok] for x in m]), [a, 1 - a])
        x = t_quantile(1 - a, k - 1) / NormalDist().inv_cdf(1 - a) * math.sqrt(k / (k - 1))
        los.append(pt + (lo - pt) * x)
        his.append(pt + (hi - pt) * x)
    return pt, float(min(los)), float(max(his))


def csi_parts(f, o, t):
    f, o = f >= t, o >= t
    return (f & o).astype(float), (f | o).astype(float)


# ---------------- scores
def sample(d: pd.DataFrame) -> dict:
    u = d.drop_duplicates("date")
    st = storms(d)
    return {"rows": len(d), "days": len(u), "storms": len({st[n] for n, o in zip(daynum(u.date), u.obs) if o >= STORM_MM}),
            **{f"days{t:g}": int((u.obs >= t).sum()) for t in THRESHOLDS}}


def one(d: pd.DataFrame, name: str) -> dict:
    f, o, st = d[name].to_numpy(float), d.obs.to_numpy(float), storms(d)
    r = {"name": name, "volume": spread(d, [f], [o], st)}
    for t in THRESHOLDS:
        F, O = f >= t, o >= t
        h, fa, m = int((F & O).sum()), int((F & ~O).sum()), int((~F & O).sum())
        div = lambda a, b: a / b if b else None
        r[f"{t:g}"] = {"csi": div(h, h + fa + m), "pod": div(h, h + m), "far": div(fa, h + fa), "bias": div(h + fa, h + m), "brier": div(fa + m, len(o)),
                       "csi_equal_calls": equal_calls(d, name, t)}
    return r


def equal_calls(d, name, t):
    """CSI when each winter x lead calls exactly as many days as the gauge had: skill with the size of the forecast taken out."""
    h = n = 0
    for _, g in d.groupby(["winter", "lead"]):
        o = (g.obs >= t).to_numpy()
        call = np.zeros(len(g), bool)
        call[np.argsort(-g[name].to_numpy(), kind="stable")[: o.sum()]] = True
        h, n = h + int((call & o).sum()), n + int((call | o).sum())
    return h / n if n else None


def diff(d: pd.DataFrame, a: str, b: str, t: float) -> tuple:
    (na, da), (nb, db) = (csi_parts(d[x].to_numpy(float), d.obs.to_numpy(float), t) for x in (a, b))
    return spread(d, [na, nb], [da, db], storms(d))


def verdict(d: pd.DataFrame, other: str) -> dict:
    """The frozen rule for blend x1.0 against `other`, on days where both are there, leads 1-3."""
    d = d[d.lead.isin(GROUPS[MAIN_GROUP]) & d[other].notna()].reset_index(drop=True)
    per = {WINTERS[y]: sample(d[d.winter == y]) for y in WINTERS}
    out = {"against": other, "sample": {**per, "both": sample(d)}}
    if any(s["days"] < MIN_DAYS or s["days10"] < MIN_EVENTS or s["storms"] < MIN_STORMS for s in per.values()):
        return {**out, "verdict": "NOT ENOUGH DATA"}
    out["diff"] = {f"{t:g}": diff(d, SHIPPED, other, t) for t in THRESHOLDS}
    out["by_winter"] = {WINTERS[y]: {f"{t:g}": diff(d[d.winter == y].reset_index(drop=True), SHIPPED, other, t) for t in THRESHOLDS} for y in WINTERS}
    v = "NO DIFFERENCE SHOWN"
    for sign, word in ((1, "HIGHER"), (-1, "LOWER")):
        low = lambda r: None if r[1] is None else (r[1] if sign > 0 else -r[2])      # the end of the range nearest the other side
        high = lambda r: None if r[1] is None else (r[2] if sign > 0 else -r[1])
        main = low(out["diff"][f"{MAIN_MM:g}"])
        if main is not None and main > 0 and all(sign * w[f"{MAIN_MM:g}"][0] > 0 for w in out["by_winter"].values()) \
                and all(high(r) is not None and high(r) >= 0 for r in out["diff"].values()):
            v = f"BLEND x1.0 {word}"
    return {**out, "verdict": v}


# ---------------- report
def p(v, k=2):
    return "-" if v is None else f"{v:.{k}f}"


def rg(r, k=2, sign=False):
    return "-" if r[0] is None else (f"{r[0]:+.{k}f}" if sign else p(r[0], k)) + (f" ({r[1]:.{k}f} to {r[2]:.{k}f})" if r[1] is not None else " (no range)")


def counts(fc: pd.DataFrame, g: pd.DataFrame) -> str:
    L = ["# Whistler Roundhouse: counts only, no gauge amount read\n",
         "| winter | days Nov-Apr | gauge days | dropped after a gap | used | longest gap, days | flag T kept |", "|---|---|---|---|---|---|---|"]
    g = g.assign(winter=winter(g.date))
    used = set(g.date[~g.after_gap])
    f = fc.assign(date=pd.to_datetime(fc.date))
    f["winter"] = winter(f.date)
    for y, name in WINTERS.items():
        s, span = g[g.winter == y], pd.date_range(f"{y}-11-01", f"{y + 1}-04-30")
        have = sorted({span[0] - pd.Timedelta(days=1), *s.date, span[-1] + pd.Timedelta(days=1)})
        L.append(f"| {name} | {len(span)} | {len(s)} | {int(s.after_gap.sum())} | {int((~s.after_gap).sum())} | "
                 f"{max((b - a).days - 1 for a, b in zip(have, have[1:]))} | {int(s.flagged.sum())} |")
    L += ["\n## Forecast days on used gauge days, by lead\n", "| winter | model | " + " | ".join(map(str, range(1, 8))) + " |", "|---|---|" + "---|" * 7]
    for y, name in WINTERS.items():
        s = f[(f.winter == y) & f.date.isin(used)]
        for m in (*OM.values(), SHIPPED, *OTHER.values()):
            L.append(f"| {name} | {m} | " + " | ".join(str(int(s.loc[s.lead == x, m].notna().sum())) for x in range(1, 8)) + " |")
    L += ["\n## Forecast water (blend x1.0, lead 1): are the missing gauge days wetter?\n",
          "| winter | mean mm, used days | mean mm, other days | days of 10+ forecast, used | not used | forecast storms on used days |", "|---|---|---|---|---|---|"]
    for y, name in WINTERS.items():
        s = f[(f.winter == y) & (f.lead == 1)].dropna(subset=SHIPPED)
        u, o = s[s.date.isin(used)], s[~s.date.isin(used)]
        wet = sorted(daynum(u.date[u[SHIPPED] >= STORM_MM]))
        L.append(f"| {name} | {u[SHIPPED].mean():.1f} | {o[SHIPPED].mean():.1f} | {len(wet)} | {int((o[SHIPPED] >= STORM_MM).sum())} | "
                 f"{sum(i == 0 or n - wet[i - 1] > STORM_GAP for i, n in enumerate(wet))} |")
    L += ["\n## GFS water at each lead, as a share of its own lead 1 (all days)\n", "| winter | " + " | ".join(map(str, range(1, 8))) + " |", "|---|" + "---|" * 7]
    for y, name in WINTERS.items():
        s = f[f.winter == y].groupby("lead").GFS.mean()
        L.append(f"| {name} | " + " | ".join(p(s.get(x, np.nan) / s.get(1, np.nan)) for x in range(1, 8)) + " |")
    return "\n".join(L) + "\n"


def score(fc: pd.DataFrame, g: pd.DataFrame) -> tuple[str, dict]:
    d, res = join(fc, g), {"tables": [], "verdicts": [], "checks": []}
    L = ["# Whistler against WHISTLER ROUNDHOUSE (1108906, 1835 m)\n", "Water. Ranges are 95%, the wider of 7-day blocks and whole storms. "
         "The gauge misses snow and sits 355 m above the forecast point, so volume is a reading, not a verdict.\n", "## Verdicts, leads 1-3, both winters\n"]
    for other in (CANADA, "NBM"):
        v = verdict(d, other)
        res["verdicts"].append(v)
        L.append(f"- **blend x1.0 against {other}: {v['verdict']}**. Samples: " + "; ".join(f"{k}: {s['rows']} rows, {s['days']} station-days "
                 f"({s['days2.5']} / {s['days10']} / {s['days20']} at 2.5 / 10 / 20 mm), {s['storms']} storms" for k, s in v["sample"].items()))
        if "diff" in v:
            L.append("  - CSI difference " + "; ".join(f"{t} mm {rg(r, 3, True)}" for t, r in v["diff"].items()))
            for w, x in v["by_winter"].items():
                L.append(f"  - {w}: " + "; ".join(f"{t} mm {rg(r, 3, True)}" for t, r in x.items()))
    head = ("| source | volume | " + " | ".join(f"CSI {t:g}" for t in THRESHOLDS) + " | POD / FAR 10 | calls 10 | Brier 10 | CSI 10, equal calls |\n" + "|---" * 9 + "|")
    def table(title, rows, names):
        s = sample(rows)
        L.append(f"\n### {title}: {s['rows']} rows, {s['days']} station-days ({s['days2.5']} / {s['days10']} / {s['days20']}), {s['storms']} storms\n\n{head}")
        for n in names:
            r = one(rows, n)
            res["tables"].append({"title": title, **s, **r})
            L.append(f"| {n} | {rg(r['volume'])} | " + " | ".join(p(r[f'{t:g}']["csi"]) for t in THRESHOLDS)
                     + f" | {p(r['10']['pod'])} / {p(r['10']['far'])} | {p(r['10']['bias'])} | {p(r['10']['brier'])} | {p(r['10']['csi_equal_calls'])} |")
    for y, name in [*WINTERS.items(), (None, "both winters")]:
        for grp, leads in GROUPS.items():
            s = d[d.lead.isin(leads) & (d.winter.eq(y) if y else True)].reset_index(drop=True)
            if s.empty:
                continue
            table(f"{name}, leads {grp}", s, [SHIPPED, CANADA, *([CANADA_FAR] if grp != "1-3" else []), *OM.values()])
            for m in OTHER.values():
                c = s[s[m].notna()].reset_index(drop=True)
                if c.date.nunique() >= 20:
                    table(f"{name}, leads {grp}, days with {m}", c, [SHIPPED, CANADA, m])
                elif len(c):
                    L.append(f"\n{name}, leads {grp}: {m} on {c.date.nunique()} station-days only, not scored.")
    L += ["\n## Does the answer hold? CSI 10 mm difference, leads 1-3, both winters (readings, no verdict)\n",
          "| gauge rule | station-days | blend x1.0 volume | blend Canada volume | x1.0 - Canada | x1.0 - NBM |", "|---|---|---|---|---|---|"]
    for name, kw in [("as frozen", {}), ("days after a gap kept", {"keep_after_gap": True}), ("gauge day one earlier", {"shift": -1}), ("gauge day one later", {"shift": 1}),
                     *[(f"gauge x{x:g} (undercatch)", {"times": x}) for x in UNDERCATCH]]:
        s = join(fc, g, **kw)
        s = s[s.lead.isin(GROUPS[MAIN_GROUP])].reset_index(drop=True)
        n = s[s.NBM.notna()].reset_index(drop=True)
        r = [s.date.nunique(), *(float(s[x].sum() / s.obs.sum()) for x in (SHIPPED, CANADA)), diff(s, SHIPPED, CANADA, MAIN_MM), diff(n, SHIPPED, "NBM", MAIN_MM) if len(n) else (None,) * 3]
        res["checks"].append([name, *r])
        L.append(f"| {name} | {r[0]} | {p(r[1])} | {p(r[2])} | {rg(r[3], 3, True)} | {rg(r[4], 3, True)} |")
    l1 = {s: join(fc, g, shift=s) for s in (-1, 0, 1)}
    L.append("\nMatch of the gauge day with ECMWF lead 1 (correlation), gauge day one earlier / same / one later: "
             + " / ".join(p(float(x[x.lead == 1][["obs", "ECMWF"]].corr().iloc[0, 1])) for x in l1.values()))
    return "\n".join(L) + "\n", res


def check_bound() -> None:
    t = next(t for t in json.loads((ROOT / "claude/test-plans.json").read_text())["tests"] if t["id"] == TEST_ID)
    pins = {f["path"]: f["sha256"] for f in t["files"]}
    me = str(Path(__file__).resolve().relative_to(ROOT))
    if t["status"] != "bound" or me not in pins:
        raise SystemExit(f"{TEST_ID} is {t['status']}: score runs once, only while the test is bound")
    for path, want in pins.items():
        if hashlib.sha256((ROOT / path).read_bytes()).hexdigest() != want:
            raise SystemExit(f"{path} is not the frozen version")


def main(mode: str, pairs: Path, truth: Path, out: Path) -> None:
    if mode not in ("counts", "score"):
        raise SystemExit(__doc__)
    if mode == "score":
        check_bound()
    fc, g = forecasts(pairs, json.loads((ROOT / "public/blend.json").read_text())), gauge(truth)
    if fc.empty or g.empty:
        raise SystemExit("no Whistler forecasts or no Roundhouse days in these files")
    out.mkdir(parents=True, exist_ok=True)
    text, res = (counts(fc, g), None) if mode == "counts" else score(fc, g)
    (out / f"whistler_roundhouse_{mode}.md").write_text(text)
    if res:
        (out / "whistler_roundhouse.json").write_text(json.dumps(res, indent=1))
    print(text)


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    main(sys.argv[1], *map(Path, sys.argv[2:]))
