#!/usr/bin/env python3
"""Read-only: our blend against the ECMWF + GEFS median on big storms. Plan: claude/prereg-blend-vs-ensemble-2026-12-24.md.

    python3 scripts/diag/blend_vs_ens.py <pairs.parquet> <wpairs.parquet> <archiveDir> <blend.json> <slr.json> <resorts.json>

Public sources only (paid rows are filtered out where the files are opened). Prints a report; writes nothing.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import duckdb
import numpy as np

ENS = ("ecmwf_ifs_ens", "gefs")
DET = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
FULL = {"ecmwf_ifs_ens": 51, "gefs": 31}
MM = (10.0, 20.0, 40.0)
NE = ("Vermont", "New York")
SEED, N_BOOT, MIN_DATES = 20261224, 1000, 30


def pooled(per_model: list[np.ndarray], qs=(0.5, 0.75)) -> list[float]:
    """scripts/projections/build_dyn.py pooled_quantiles, unrounded: each model's members share equal total weight."""
    v = np.concatenate(per_model)
    w = np.concatenate([np.full(len(a), 1.0 / len(a)) for a in per_model])
    o = np.argsort(v)
    v, w = v[o], w[o]
    cum = (np.cumsum(w) - w / 2) / w.sum()
    return [float(np.interp(q, cum, v)) for q in qs]


def load_det(con, pairs, wpairs, blend) -> None:
    con.execute("CREATE TABLE w(lead INT, model VARCHAR, w DOUBLE)")
    con.executemany("INSERT INTO w VALUES (?,?,?)", [(int(l), m, v) for l, ws in blend["weights"].items() for m, v in ws.items()])
    con.execute("CREATE TABLE fac(model VARCHAR, lead INT, region VARCHAR, f DOUBLE)")
    con.executemany("INSERT INTO fac VALUES (?,?,?,?)", [(*k.split("|"), v) for k, v in blend["factors"].items()])
    con.execute("CREATE TABLE pool(model VARCHAR, lead INT, f DOUBLE)")
    con.executemany("INSERT INTO pool VALUES (?,?,?)", [(*k.split("|"), v) for k, v in blend["pooled_factors"].items()])
    # West: resort-local days. Window = the local day in UTC.
    con.execute(f"""CREATE TABLE west AS
      WITH d AS (SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date, lead_day AS lead, split,
                        any_value(fc_amount) AS fc, any_value(fc_temp_c) AS tc, any_value(obs) AS obs, any_value(obs_depth_peak_gain_cm) AS peak
                 FROM read_parquet('{pairs}')
                 WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid'
                   AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7 AND split IN ('train', 'test', 'live')
                   AND region <> 'Washington' GROUP BY ALL)
      SELECT 'west' AS area, resort_id, any_value(region) AS region, local_date, any_value(split) AS split, lead,
             timezone(any_value(r.tz), CAST(local_date AS TIMESTAMP)) AS ws, timezone(any_value(r.tz), CAST(local_date AS TIMESTAMP) + INTERVAL 1 DAY) AS we,
             any_value(obs) AS obs, any_value(peak) AS peak, avg(tc) AS tc, 'slope' AS cls, 0.0 AS km,
             sum(w.w * fc * coalesce(fac.f, pool.f, 1)) / sum(w.w) AS blend, sum(w.w * fc) / sum(w.w) AS blend1
      FROM d JOIN w USING (lead, model) JOIN rz r USING (resort_id) LEFT JOIN fac USING (model, lead, region) LEFT JOIN pool USING (model, lead)
      GROUP BY resort_id, local_date, lead HAVING count(*) = {len(DET)}""")
    con.execute(f"""CREATE TABLE ne AS
      WITH d AS (SELECT split_part(source_label, ':', 2) AS model, region, resort_id, ws, we, lead_day AS lead, split, elev_class, station_km,
                        any_value(fc) AS fc, any_value(obs) AS obs
                 FROM read_parquet('{wpairs}')
                 WHERE source = 'open-meteo-previous-runs' AND NOT paid AND product = 'cocorahs' AND space = 'liquid' AND region IN {NE}
                   AND lead_day BETWEEN 1 AND 7 AND fc IS NOT NULL AND obs IS NOT NULL GROUP BY ALL)
      SELECT 'northeast' AS area, resort_id, any_value(region) AS region, CAST(timezone(any_value(r.tz), we - INTERVAL 1 SECOND) AS DATE) AS local_date,
             any_value(split) AS split, lead, ws, we, any_value(obs) AS obs, NULL::DOUBLE AS peak, NULL::DOUBLE AS tc,
             any_value(elev_class) AS cls, any_value(station_km) AS km, NULL::DOUBLE AS blend, sum(w.w * fc) / sum(w.w) AS blend1
      FROM d JOIN w USING (lead, model) JOIN rz r USING (resort_id)
      GROUP BY resort_id, ws, we, lead HAVING count(*) = {len(DET)}""")
    con.execute("CREATE TABLE cases AS SELECT * FROM west UNION ALL SELECT * FROM ne")
    con.execute("CREATE TABLE wins AS SELECT row_number() OVER () AS wid, * FROM (SELECT DISTINCT resort_id, ws, we FROM cases)")


def load_ens(con, archive: Path) -> dict:
    """{(wid, lead): (median, mean, p75, share >= 10, 20, 40)}, from 00Z members summed over each window. A member that does not cover the
    whole window is dropped; a model short of members drops the case."""
    out: dict = {}
    months = sorted((archive / "source=dynamical-ens").glob("month=*"))
    if not months:
        raise SystemExit("no dynamical-ens months")
    short = 0
    for mdir in months:
        files = [str(p) for p in sorted(mdir.glob("*.parquet"))]
        if not files:
            continue
        rows = con.execute(f"""
          WITH b AS (SELECT resort_id, model, member, CAST(issued_at AS TIMESTAMPTZ) AS init, CAST(valid_start AS TIMESTAMPTZ) AS vs,
                            CAST(valid_end AS TIMESTAMPTZ) AS ve, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) AS v
                     FROM read_parquet({files}, union_by_name = true, hive_partitioning = false)
                     WHERE source = 'dynamical-ens' AND kind = 'forecast' AND variable = 'precip' AND value IS NOT NULL AND model IN {ENS}
                       AND hour(CAST(issued_at AS TIMESTAMPTZ)) = 0 AND CAST(valid_end AS TIMESTAMPTZ) > CAST(valid_start AS TIMESTAMPTZ)
                       AND resort_id IN (SELECT resort_id FROM wins) GROUP BY ALL),
          m AS (SELECT t.wid, CAST(floor(epoch(any_value(t.ws) - b.init) / 86400) AS INT) + 1 AS lead, b.init, b.model, b.member,
                       sum(b.v * epoch(least(b.ve, t.we) - greatest(b.vs, t.ws)) / epoch(b.ve - b.vs)) AS amt,
                       sum(epoch(least(b.ve, t.we) - greatest(b.vs, t.ws))) AS cov, any_value(epoch(t.we - t.ws)) AS len
                FROM wins t JOIN b ON b.resort_id = t.resort_id AND b.vs < t.we AND b.ve > t.ws
                WHERE b.init <= t.ws AND b.init > t.ws - INTERVAL 8 DAY
                GROUP BY t.wid, b.init, b.model, b.member)
          SELECT wid, lead, model, list(amt) FROM m WHERE abs(cov - len) < 36 GROUP BY wid, lead, init, model ORDER BY wid, lead""").fetchall()
        got: dict = {}
        for wid, lead, model, amts in rows:
            if (wid, lead) in got and model in got[(wid, lead)]:
                raise SystemExit(f"two {model} runs for one window and lead")
            got.setdefault((wid, lead), {})[model] = np.array(amts, float)
        for key, ms in got.items():
            if any(len(ms.get(m, ())) != FULL[m] for m in ENS):
                short += 1
                continue
            arrs = [ms[m] for m in ENS]
            med, p75 = pooled(arrs)
            out[key] = (med, float(np.mean([a.mean() for a in arrs])), p75, *[float(np.mean([(a >= t).mean() for a in arrs])) for t in MM])
        print(f"ensemble {mdir.name}: {len(got)} window-leads", file=sys.stderr, flush=True)
    print(f"window-leads dropped for missing members: {short}")
    return out


def build(con, ens: dict) -> dict:
    c = con.execute("""SELECT area, resort_id, region, local_date, split, lead, obs, peak, tc, cls, km, blend, blend1, wid
                       FROM cases JOIN wins USING (resort_id, ws, we)""").fetchnumpy()
    d = {k: np.ma.filled(v, np.nan) if v.dtype.kind == "f" else np.asarray(v) for k, v in c.items()}
    names = ("med", "mean", "p75", "s10", "s20", "s40")
    nan = (np.nan,) * len(names)
    now = np.array([ens.get((w, l), nan) for w, l in zip(d["wid"].tolist(), d["lead"].tolist())])
    old = np.array([ens.get((w, l + 1), nan) for w, l in zip(d["wid"].tolist(), d["lead"].tolist())])
    for i, n in enumerate(names):
        d[n], d[n + "_old"] = now[:, i], old[:, i]
    print(f"cases {len(d['obs'])}, with a complete ensemble {int(np.isfinite(d['med']).sum())}")
    return d


def sub(d, m):
    return {k: v[m] for k, v in d.items()}


class Boot:
    """Whole-date-block draws shared by every arm; range = the wider of 7-day and 3-day blocks."""

    def __init__(self, dates):
        day = dates.astype("datetime64[D]").astype(int)
        self.sets = []
        for n in (7, 3):
            _, inv = np.unique(day // n, return_inverse=True)
            k = inv.max() + 1
            self.sets.append((inv, k, np.random.default_rng(SEED).integers(0, k, (N_BOOT, k))))

    def rng(self, fn, *cols):
        """fn(sums of cols) -> statistic; cols are per-row numbers."""
        best = None
        for inv, k, idx in self.sets:
            s = [np.bincount(inv, c, k)[idx].sum(1) for c in cols]
            with np.errstate(all="ignore"):
                x = fn(*s)
            x = x[np.isfinite(x)]
            if len(x):
                r = np.percentile(x, [5, 95])
                best = r if best is None or r[1] - r[0] > best[1] - best[0] else best
        return best


def csi(h, f, o):
    return h / (f + o - h)


def cut(x, n):
    """Threshold at which x calls n events (ties go over together)."""
    return np.inf if n == 0 else np.sort(x)[-n]


def fmt(r):
    return "-" if r is None else f"{r[0]:+.3f} to {r[1]:+.3f}"


def score(d, arms, title, ts=MM, obs="obs"):
    ok = np.isfinite(d[obs]) & np.isfinite(d["med"])
    d = sub(d, ok)
    n = len(d[obs])
    print(f"\n### {title}: {n} rows, {len(np.unique(d['local_date']))} dates, {len(np.unique(d['resort_id']))} resorts")
    if n < 50:
        print("too few rows")
        return
    b, o = Boot(d["local_date"]), d[obs]
    base = arms[0]
    print("forecast / observed: " + ", ".join(f"{a} {d[a].sum() / max(o.sum(), 1e-9):.2f}" for a in arms))
    print("| >= | arm | events | event dates | POD | FAR | CSI | freq bias | Brier | CSI same count | " + base + " minus arm (90%) | same count (90%) |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for t in ts:
        e = o >= t
        nd = len(np.unique(d["local_date"][e]))
        fb, mb = d[base] >= t, d[base] >= cut(d[base], int(e.sum()))
        for a in arms:
            f, m = d[a] >= t, d[a] >= cut(d[a], int(e.sum()))
            h, nf, ne = (f & e).sum(), f.sum(), e.sum()
            c1 = c2 = "-"
            if a != base and ne:
                dif = lambda hb, fbn, ha, fan, en: csi(hb, fbn, en) - csi(ha, fan, en)  # noqa: E731
                c1 = f"{csi((fb & e).sum(), fb.sum(), ne) - csi(h, nf, ne):+.3f} ({fmt(b.rng(dif, fb & e, fb, f & e, f, e))})"
                c2 = f"{csi((mb & e).sum(), mb.sum(), ne) - csi((m & e).sum(), m.sum(), ne):+.3f} ({fmt(b.rng(dif, mb & e, mb, m & e, m, e))})"
            br = f"{((f * 1.0 - e) ** 2).mean():.4f}"
            if ne:
                print(f"| {t:g} | {a} | {ne} | {nd}{' THIN' if nd < MIN_DATES else ''} | {h / ne:.2f} | {1 - h / max(nf, 1):.2f} | {csi(h, nf, ne):.3f} | "
                      f"{nf / ne:.2f} | {br} | {csi((m & e).sum(), m.sum(), ne):.3f} | {c1} | {c2} |")
        if obs == "obs" and e.sum():
            print(f"| {t:g} | member share | {e.sum()} | {nd} | | | | | {((d[f's{t:g}'] - e) ** 2).mean():.4f} | | | |")


def disagree(d, arm, title):
    """What fell when our number was big, by how far it stood above the median."""
    ok = np.isfinite(d["med"]) & np.isfinite(d["obs"]) & (d[arm] >= 25)
    d = sub(d, ok)
    r = d[arm] / np.maximum(d["med"], 0.1)
    print(f"\n### {title}: days {arm} said 25 mm or more")
    print("| blend / median | rows | dates | blend mm | median mm | p75 mm | observed mm | middle observed | observed / blend (90%) | observed / median | blend closer | reached blend | 10+ fell | 20+ fell | at or under median |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for name, m in (("under 1.5", r < 1.5), ("1.5-2.5", (r >= 1.5) & (r < 2.5)), ("2.5+ (Stratton-like)", r >= 2.5), ("all", r > 0)):
        x = sub(d, m)
        if not m.sum():
            print(f"| {name} | 0 |")
            continue
        o, f, md = x["obs"], x[arm], x["med"]
        rr = Boot(x["local_date"]).rng(lambda a, b: a / b, o, f)
        print(f"| {name} | {m.sum()} | {len(np.unique(x['local_date']))} | {f.mean():.1f} | {md.mean():.1f} | {x['p75'].mean():.1f} | {o.mean():.1f} | {np.median(o):.1f} | "
              f"{o.sum() / f.sum():.2f} ({fmt(rr)}) | {o.sum() / max(md.sum(), 1e-9):.2f} | {(abs(o - f) < abs(o - md)).mean():.0%} | "
              f"{(o >= f).mean():.0%} | {(o >= 10).mean():.0%} | {(o >= 20).mean():.0%} | {(o <= md).mean():.0%} |")


def snow_cm(d, slr):
    a = np.full(len(d["obs"]), slr["a"], float)
    b = np.full(len(d["obs"]), slr["b"], float)
    for i, rid in enumerate(d["resort_id"]):
        e = slr["regions"].get(slr["region_of"].get(rid, ""), {})
        if e.get("promoted") and "a" in e:
            a[i], b[i] = e["a"], e["b"]
    return np.where(d["tc"] > 2, 0.0, np.clip(a + b * d["tc"], *slr["clamp"]) / 10)


def main(pairs, wpairs, archive, blend_p, slr_p, resorts_p) -> None:
    blend, slr = json.load(open(blend_p)), json.load(open(slr_p))
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)")
    con.executemany("INSERT INTO rz VALUES (?,?)", [(r["id"], r["tz"]) for r in json.load(open(resorts_p))["resorts"]])
    load_det(con, pairs, wpairs, blend)
    print(con.execute("SELECT area, split, count(*), count(DISTINCT local_date), min(local_date), max(local_date) FROM cases GROUP BY ALL ORDER BY ALL").fetchall())
    d = build(con, load_ens(con, Path(archive)))
    west, ne = sub(d, d["area"] == "west"), sub(d, d["area"] == "northeast")
    judged = np.isin(west["split"], ["test", "live"])
    lead = west["lead"]
    arms = ("blend", "blend1", "med", "mean", "p75")
    print("\n## WEST, water")
    score(sub(west, judged & (lead >= 4)), arms, "MAIN: leads 4-7, 2025-26 + this season")
    score(sub(west, judged & (lead >= 4)), ("blend", "med_old", "mean_old"), "sensitivity: ensemble one lead older, leads 4-7")
    score(sub(west, judged & (lead == 4)), arms, "lead 4 only (clean GFS)")
    score(sub(west, judged & (lead <= 3)), arms, "leads 1-3")
    for s, name in (("train", "2024-25 (factors fitted here, not judged)"), ("test", "2025-26"), ("live", "2026-27 to date (GFS sound)")):
        score(sub(west, (west["split"] == s) & (lead >= 4)), arms, f"leads 4-7, {name}")
    for g in sorted(set(west["region"])):
        score(sub(west, judged & (lead >= 4) & (west["region"] == g)), ("blend", "med"), f"leads 4-7, {g}", ts=(20.0,))
    for arm in ("blend", "blend1"):
        disagree(sub(west, judged & (lead >= 4)), arm, "leads 4-7, judged winters")
        disagree(sub(west, judged & (lead == 4)), arm, "lead 4, judged winters")
        disagree(sub(west, lead == 4), arm, "lead 4, all three winters")
        disagree(sub(west, (west["split"] == "live") & (lead >= 4)), arm, "leads 4-7, this season")
    s = sub(west, judged & (lead >= 4) & np.isfinite(west["tc"]))
    k = snow_cm(s, slr)
    for a in ("blend", "med", "mean"):
        s[a] = s[a] * k
    print("\n## WEST, snow in cm: every arm through our ratio and temperature, against SNOTEL hourly peak depth gain")
    score(s, ("blend", "med", "mean"), "leads 4-7", ts=(15.0, 30.0), obs="peak")
    print("\n## NORTHEAST (Vermont, New York), water at CoCoRaHS boards, rain included")
    main_set = np.isin(ne["cls"], ["slope", "upper"]) & (ne["km"] <= 25)
    for m, name in ((main_set, "boards near mid height"), (ne["lead"] > 0, "all boards, reading only")):
        for lo, hi in ((4, 7), (4, 4), (1, 3)):
            x = sub(ne, m & (ne["lead"] >= lo) & (ne["lead"] <= hi))
            score(x, ("blend1", "med", "mean", "p75"), f"{name}, leads {lo}-{hi}", ts=MM)
            disagree(x, "blend1", f"{name}, leads {lo}-{hi}")


if __name__ == "__main__":
    if len(sys.argv) != 7:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
