#!/usr/bin/env python3
"""Hindcast of the Looking ahead ensemble-odds row (src/lib/lookahead.js ensembleRow) on past winters.

    python3 scripts/ensrow/hindcast.py <archiveDir> <station_pairs.csv> <outDir> --mode coverage|counts|score [--stations strict|app] [--fill x.json]

Rules: claude/prereg-ensemble-row-hindcast-2026-12-29.md, frozen before any score. Section numbers below refer to it.
Event: region mean of each member's new snow over resort-local days D+5..D+10 (D = UTC date of the 00Z run) >= 30 cm.
Public models and public truth only. Nothing in the app reads any output. `counts` prints samples and no skill.
Missing is dropped, never zero. Failures are loud.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/verify"))
from longrange import CAL_RIDGE, fit_logistic  # noqa: E402  the existing calibration fit

REGIONS = {
    "Sierra": ["palisades", "heavenly", "kirkwood", "sugar-bowl", "northstar", "mt-rose", "sierra-at-tahoe", "homewood", "bear-valley"],
    "Cascades": ["mt-baker", "crystal", "stevens-pass", "mt-bachelor", "mt-hood-meadows", "timberline", "mt-hood-skibowl"],
    "Wasatch": ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"],
    "Rockies": ["telluride", "crested-butte", "aspen-highlands", "steamboat", "vail", "breckenridge", "arapahoe-basin", "jackson-hole",
                "grand-targhee", "sun-valley", "big-sky", "taos", "wolf-creek", "ski-santa-fe"],
}
BC = {"BC": ["revelstoke", "kicking-horse", "fernie", "red-mountain", "whitewater", "panorama", "kimberley", "big-white", "silverstar",
             "sun-peaks", "whistler", "cypress", "lake-louise", "sunshine", "norquay", "marmot"]}
MODELS = ("ecmwf_ifs_ens", "gefs", "ecmwf_aifs_ens")
FIRST_DAY, N_DAYS = 5, 6                      # the row's window: D+5 .. D+10
MIN_MEMBERS, MIN_SHARE, MIN_RESORTS = 0.9, 0.6, 3
CLIM_DAYS, CLIM_MIN_WINTERS, CLIM_MIN_WINDOWS = 15, 3, 60
BLOCKS, N_BOOT, WIDEN, SEED = (10, 20), 4000, 1.25, 20261229
WET_CM, STORM_GAP, MIN_STORMS = 2.5, 2, 5
MAX_GAIN_MM, LAPSE = 150.0, 0.0065
MIN_LIVE, STRETCH_SHARE = 20, 0.8
BINS = ((0, .3), (.3, .6), (.6, 1.0001))
FIT, TEST, LIVE = 2024, 2025, 2026
FORMS = ("spread", "slope")


def log(m): print(m, file=sys.stderr, flush=True)


def winter_of(d: date) -> int: return d.year if d.month >= 7 else d.year - 1


# ---------------------------------------------------------------- snow arithmetic
def slr_line(slr: dict, rid: str):
    e = slr.get("regions", {}).get(slr.get("region_of", {}).get(rid, ""), {})
    a, b = (e["a"], e["b"]) if e.get("promoted") and "a" in e else (slr["a"], slr["b"])
    return a, b, slr["clamp"][0], slr["clamp"][1]


def day_new_snow(prev, day, line, median_slr):
    """season.js dayNewSnowCm with the resort's own ratio line. Returns (snow cm, water mm, note) or (None, None, why)."""
    if not prev or not day:
        return None, None, "no reading"
    def gain(k):
        return day[k] - prev[k] if day.get(k) is not None and prev.get(k) is not None else None
    w = gain("swe")
    if w is None:
        w = gain("precip_accum")
    if w is None:
        return None, None, "no reading"
    if w > MAX_GAIN_MM:
        return None, None, "sensor fault"
    if w <= 0:
        return 0.0, 0.0, ""
    rose = gain("snow_depth")
    if w < 5 and not (rose is not None and rose >= 1):
        return 0.0, w, "one step, depth missing" if rose is None else ""
    hi, lo = day.get("temp_max"), day.get("temp_min")
    if hi is None or lo is None:
        return w * median_slr / 10, w, "no temperature"
    t = (hi + lo) / 2
    if t > 1:
        return 0.0, w, ""
    a, b, c0, c1 = line
    return w * min(c1, max(c0, a + b * t)) / 10, w, ""


# ---------------------------------------------------------------- statistics
def bss(f, c):
    return float(1 - f.sum() / c.sum()) if len(f) and c.sum() > 0 else float("nan")


def ratio_range(num, den, q=5.0):
    """Range of sum(num)/sum(den) over issue dates (arrays in date order): the section 4 rule."""
    n = len(num)
    est = float(num.sum() / den.sum())
    lo, hi = est, est
    for L in BLOCKS:
        rng = np.random.default_rng(SEED + L)
        k = math.ceil(n / L)
        idx = (rng.integers(0, n, (N_BOOT, k))[:, :, None] + np.arange(L)) % n
        idx = idx.reshape(N_BOOT, -1)[:, :n]
        with np.errstate(all="ignore"):
            b = num[idx].sum(1) / den[idx].sum(1)
        lo, hi = min(lo, float(np.nanpercentile(b, q))), max(hi, float(np.nanpercentile(b, 100 - q)))
    return est, est - WIDEN * (est - lo), est + WIDEN * (hi - est)


def skill(rows):
    """rows: list of dicts p, o, c in date order -> bss and its range."""
    p, o, c = (np.array([r[k] for r in rows], float) for k in ("p", "o", "c"))
    f, r = (p - o) ** 2, (c - o) ** 2
    if len(rows) < 2 or r.sum() <= 0:
        return dict(n=len(rows), events=int(o.sum()), bss=None, lo=None, hi=None)
    e, lo, hi = ratio_range(r - f, r)
    return dict(n=len(rows), events=int(o.sum()), base=float(o.mean()), clim=float(c.mean()), mean_p=float(p.mean()),
                brier=float(f.mean()), brier_clim=float(r.mean()), bss=e, lo=lo, hi=hi)


def reliability(rows, key="p"):
    out = []
    for a, b in BINS:
        x = [r for r in rows if a <= r[key] < b]
        out.append((len(x), float(np.mean([r[key] for r in x])) if x else None, float(np.mean([r["o"] for r in x])) if x else None))
    return out


def storms(daily: dict, gap=STORM_GAP, total=30.0):
    """daily: date -> region-mean cm. Runs of wet days with at most `gap` days between them that are not wet."""
    out, cur = [], None
    for d in sorted(x for x, v in daily.items() if v is not None and v >= WET_CM):
        if cur and (d - cur[1]).days - 1 <= gap:
            cur = [cur[0], d, cur[2] + daily[d]]
            out[-1] = cur
        else:
            cur = [d, d, daily[d]]
            out.append(cur)
    return [s for s in out if s[2] >= total]


def logit(x):
    x = np.clip(x, 1e-4, 1 - 1e-4)
    return np.log(x / (1 - x))


def cal_x(rows):
    p, n = np.array([r["p"] for r in rows]), np.array([r["n_mem"] for r in rows], float)
    return logit((p * n + 0.5) / (n + 1))


def cal_fit(rows, form):
    x, o = cal_x(rows), np.array([r["o"] for r in rows], float)
    one = np.zeros(len(x)) if form == "spread" else np.ones(len(x))
    w = fit_logistic(np.column_stack([one, x]), o, ridge=CAL_RIDGE)
    return (0.0, float(w[1])) if form == "spread" else (float(w[0]), float(w[1]))


def cal_apply(w, rows):
    return 1 / (1 + np.exp(-(w[0] + w[1] * cal_x(rows))))


def pooled_gain(rows, q=5.0):
    """rows (any regions) with p, q, o, c, d -> gain in BSS from calibrating; dates resampled whole."""
    by = {}
    for r in rows:
        a = by.setdefault(r["d"], [0.0, 0.0])
        a[0] += (r["p"] - r["o"]) ** 2 - (r["q"] - r["o"]) ** 2
        a[1] += (r["c"] - r["o"]) ** 2
    a = np.array([by[d] for d in sorted(by)])
    return ratio_range(a[:, 0], a[:, 1], q)


# ---------------------------------------------------------------- reading
def files_sql(d: Path):
    fs = sorted(str(p) for p in d.rglob("*.parquet"))
    if not fs:
        raise SystemExit(f"no parquet files under {d}")
    return "[" + ", ".join("'" + f.replace("'", "''") + "'" for f in fs) + "]"


def read_pairs(path: Path, regions):
    want = {r for rs in regions.values() for r in rs}
    out = {}
    for r in csv.DictReader(open(path)):
        if r["resort_id"] in want and r["tier"] == "mid" and r["pair_quality"] == "strict":
            out[r["resort_id"]] = (r["truth_source"], r["station_id"])
    if not out:
        raise SystemExit("station_pairs.csv gives no strict mid pair for any region resort")
    return out


def app_pairs(season):
    """The station the app itself shows for each resort: the highest of the three nearest."""
    return {r: ("snotel", season["resorts"][r]["station"]["id"]) for rs in REGIONS.values() for r in rs if season["resorts"].get(r, {}).get("station")}


def fill_gaps(series, sn, fill):
    """Readings the archive lacks (fill_awdb.mjs). The archive always wins; water both hold must agree, or the dates are off."""
    same = off = added = 0
    for r, st in sn.items():
        for ds, x in fill.get(st, {}).items():
            have = series.setdefault(r, {}).setdefault(date.fromisoformat(ds), {})
            if "swe" in have and "swe" in x:
                same, off = same + (abs(have["swe"] - x["swe"]) < 0.1), off + (abs(have["swe"] - x["swe"]) >= 0.1)
            for k, v in x.items():
                if k not in have:
                    have[k], added = v, added + 1
    log(f"filled {added} readings from AWDB; pillow readings held by both: {same} equal, {off} different")
    if same < 1000 or off > 0.02 * same:
        raise SystemExit("AWDB readings do not line up with the archive's")


def truth_daily(con, archive: Path, pairs, tz, slr, fill=None):
    """-> {resort: {date: (snow, water)}} plus counts of notes."""
    series = {}
    sn = {r: s for r, (src, s) in pairs.items() if src == "snotel"}
    if sn:
        con.execute("CREATE OR REPLACE TEMP TABLE sp(resort_id VARCHAR, station_id VARCHAR, tz VARCHAR)")
        con.executemany("INSERT INTO sp VALUES (?, ?, ?)", [(r, s, tz[r]) for r, s in sn.items()])
        for r, d, v, x in con.execute(f"""
            WITH s AS (SELECT station_id, variable, CAST(valid_start AS TIMESTAMPTZ) AS vs, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) AS value
                       FROM read_parquet({files_sql(archive / 'source=snotel')}, union_by_name = true, hive_partitioning = false)
                       WHERE kind = 'observation' AND period_label = 'daily' AND value IS NOT NULL
                         AND variable IN ('swe', 'snow_depth', 'precip_accum', 'temp_max', 'temp_min', 'temp')
                         AND station_id IN (SELECT station_id FROM sp) GROUP BY ALL)
            SELECT p.resort_id, CAST(timezone(p.tz, s.vs + INTERVAL 1 HOUR) AS DATE), s.variable, s.value FROM s JOIN sp p USING (station_id)""").fetchall():
            series.setdefault(r, {}).setdefault(d, {})[v] = x
    if fill:
        fill_gaps(series, sn, fill)
    bc = {r: s for r, (src, s) in pairs.items() if src == "bc-asws"}
    if bc:
        con.execute("CREATE OR REPLACE TEMP TABLE bp(resort_id VARCHAR, station_id VARCHAR, tz VARCHAR)")
        con.executemany("INSERT INTO bp VALUES (?, ?, ?)", [(r, s, tz[r]) for r, s in bc.items()])
        con.execute(f"""CREATE OR REPLACE TEMP TABLE bh AS
            WITH h AS (SELECT station_id, variable, CAST(valid_start AS TIMESTAMPTZ) AS vs, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) AS value
                       FROM read_parquet({files_sql(archive / 'source=bc-asws')}, union_by_name = true, hive_partitioning = false)
                       WHERE kind = 'observation' AND period_label = 'hourly' AND value IS NOT NULL
                         AND station_id IN (SELECT station_id FROM bp) GROUP BY ALL)
            SELECT p.resort_id, h.variable, timezone(p.tz, h.vs) AS lt, h.value FROM h JOIN bp p USING (station_id)""")
        # the median of 23, 00, 01 h around midnight, filed under the day it ENDS, so gains read like SNOTEL's
        for r, d, v, x in con.execute("""SELECT resort_id, CAST(lt + INTERVAL 90 MINUTE AS DATE) - 1, variable, median(value) FROM bh
                WHERE variable IN ('swe', 'snow_depth', 'precip_accum') AND hour(lt) IN (23, 0, 1) GROUP BY ALL HAVING count(*) >= 2""").fetchall():
            series.setdefault(r, {}).setdefault(d, {})[v] = x
        for r, d, hi, lo in con.execute("""SELECT resort_id, CAST(lt AS DATE), max(value), min(value) FROM bh WHERE variable = 'temp'
                GROUP BY ALL HAVING count(*) >= 20""").fetchall():
            series.setdefault(r, {}).setdefault(d, {}).update(temp_max=hi, temp_min=lo)
    out, notes = {}, {}
    for r, days in series.items():
        line = slr_line(slr, r)
        for d, x in days.items():
            if "temp_max" in x and "temp_min" in x and not (-50 <= x["temp_min"] <= x["temp_max"] <= 35):
                x.pop("temp_max"), x.pop("temp_min")
        for d, x in days.items():
            s, w, note = day_new_snow(days.get(d - timedelta(1)), x, line, slr["median_observed_slr"])
            if note and winter_of(d) >= 2020 and d.month in (11, 12, 1, 2, 3, 4):
                notes[note] = notes.get(note, 0) + 1
            if s is not None:
                out.setdefault(r, {})[d] = (s, w)
    return out, series, notes


def window_totals(con, offs):
    """Table blk(mdl, day, rid, member, vs, ve, snow, precip) -> (model, day, resort, member, off, snow, water) for every member
    whose blocks cover the whole window. offs: (first day after the issue date, days, SQL condition on mdl and day)."""
    wins = " UNION ALL ".join(f"""
        SELECT mdl, day, rid, {off} AS off, timezone(tz, CAST(day + {off} AS TIMESTAMP)) AS ws, timezone(tz, CAST(day + {off + n} AS TIMESTAMP)) AS we
        FROM (SELECT DISTINCT mdl, day, rid FROM blk) k JOIN rz ON rz.resort_id = k.rid WHERE {cond}""" for off, n, cond in offs)
    con.execute(f"""
    CREATE OR REPLACE TEMP TABLE tot AS
    SELECT mdl, day, rid, member, off, sum(snow * f) AS snow, sum(precip * f) AS water, sum(f * secs) AS cov, any_value(want) AS want,
           count(*) FILTER (WHERE snow IS NULL OR precip IS NULL) AS holes
    FROM (SELECT b.mdl, b.day, b.rid, b.member, w.off, b.snow, b.precip, epoch(b.ve - b.vs) AS secs, epoch(w.we - w.ws) AS want,
                 epoch(least(b.ve, w.we) - greatest(b.vs, w.ws)) / epoch(b.ve - b.vs) AS f
          FROM blk b JOIN ({wins}) w ON w.mdl = b.mdl AND w.day = b.day AND w.rid = b.rid AND b.vs < w.we AND b.ve > w.ws)
    GROUP BY mdl, day, rid, member, off""")
    if con.execute("SELECT count(*) FROM tot WHERE cov > want + 1").fetchone()[0]:
        raise SystemExit("a forecast window is covered more than once (overlapping blocks)")
    return con.execute("SELECT mdl, day, rid, member, off, snow, water FROM tot WHERE abs(cov - want) <= 1 AND holes = 0").fetchall()


def dynamical_blocks(con, mdir: Path, slr, mid):
    con.execute(f"""
    CREATE OR REPLACE TEMP TABLE raw6 AS
    SELECT model, resort_id, CAST(issued_at AS TIMESTAMPTZ) AS iss, member, CAST(valid_start AS TIMESTAMPTZ) AS vs, CAST(valid_end AS TIMESTAMPTZ) AS ve,
           variable, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) AS value, arg_max(elevation_m, CAST(fetched_at AS TIMESTAMPTZ)) AS cell
    FROM read_parquet({files_sql(mdir)}, union_by_name = true, hive_partitioning = false)
    WHERE source = 'dynamical-ens' AND kind = 'forecast' AND variable IN ('precip', 'temp_min', 'temp_max', 'frozen_pct_mean')
      AND model IN {MODELS} AND hour(CAST(issued_at AS TIMESTAMPTZ)) = 0 AND resort_id IN (SELECT resort_id FROM rz)
      AND CAST(valid_end AS TIMESTAMPTZ) > CAST(valid_start AS TIMESTAMPTZ)
      AND epoch(CAST(valid_start AS TIMESTAMPTZ) - CAST(issued_at AS TIMESTAMPTZ)) < 13 * 86400
    GROUP BY ALL""")
    con.execute(f"""
    CREATE OR REPLACE TEMP TABLE blk AS
    WITH p AS (
      SELECT model AS mdl, CAST(iss AS DATE) AS day, resort_id AS rid, member, vs, ve,
             max(value) FILTER (WHERE variable = 'precip') AS precip, max(value) FILTER (WHERE variable = 'temp_min') AS t0,
             max(value) FILTER (WHERE variable = 'temp_max') AS t1, max(value) FILTER (WHERE variable = 'frozen_pct_mean') AS fp, max(cell) AS cell
      FROM raw6 GROUP BY ALL
    ), t AS (SELECT p.*, z.a, z.b, z.c0, z.c1, (t0 + t1) / 2 - coalesce({LAPSE} * (z.mid - p.cell), 0) AS t FROM p JOIN rz z ON z.resort_id = p.rid)
    SELECT mdl, day, rid, member, vs, ve, precip,
           precip * CASE WHEN fp IS NOT NULL THEN least(greatest(fp / 100, 0), 1) ELSE least(greatest((1.5 - t) / 3, 0), 1) END
                  * least(c1, greatest(c0, a + b * t)) / 10 AS snow
    FROM t""")


def openmeteo_blocks(con, archive: Path):
    con.execute(f"""
    CREATE OR REPLACE TEMP TABLE blk AS
    WITH r AS (
      SELECT resort_id, CAST(coalesce(issued_at, fetched_at) AS TIMESTAMPTZ) AS iss, member, CAST(valid_start AS TIMESTAMPTZ) AS vs, CAST(valid_end AS TIMESTAMPTZ) AS ve, variable, value
      FROM read_parquet({files_sql(archive / 'source=open-meteo-ensemble')}, union_by_name = true, hive_partitioning = false)
      WHERE kind = 'forecast' AND model = 'ecmwf_ifs025' AND variable IN ('snow', 'precip', 'temp_min', 'temp_max') AND value IS NOT NULL
        AND resort_id IN (SELECT resort_id FROM rz)
    ), l AS (SELECT resort_id, CAST(iss AS DATE) AS day, max(iss) AS iss FROM r GROUP BY ALL
    ), p AS (
      SELECT r.resort_id AS rid, l.day, r.member, r.vs, r.ve, max(value) FILTER (WHERE variable = 'snow') AS s7, max(value) FILTER (WHERE variable = 'precip') AS precip,
             avg(value) FILTER (WHERE variable IN ('temp_min', 'temp_max')) AS t
      FROM r JOIN l USING (resort_id, iss) GROUP BY ALL)
    SELECT 'om_ecmwf' AS mdl, day, rid, member, vs, ve, precip, s7 * least(z.c1, greatest(z.c0, z.a + z.b * t)) / 7 AS snow
    FROM p JOIN rz z ON z.resort_id = p.rid""")


def nohrsc_daily(con, archive: Path, resorts):
    """24 h ending 12 UTC, filed under the day before it ends. Same (snow, water) shape; water is not measured."""
    out = {}
    for r, d, v in con.execute(f"""
        SELECT resort_id, CAST(CAST(valid_end AS TIMESTAMPTZ) AS DATE) - 1, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ))
        FROM read_parquet({files_sql(archive / 'source=nohrsc-snowfall')}, union_by_name = true, hive_partitioning = false)
        WHERE variable = 'snowfall_24h' AND unit = 'cm' AND value BETWEEN 0 AND 150 GROUP BY 1, 2""").fetchall():
        if r in resorts:
            out.setdefault(r, {})[d] = (v, None)
    return out


# ---------------------------------------------------------------- windows
def six(truth, r, s, k):
    v = [truth.get(r, {}).get(s + timedelta(i)) for i in range(N_DAYS)]
    return None if any(x is None or x[k] is None for x in v) else sum(x[k] for x in v)


def min_resorts(n_scorable, floor=MIN_RESORTS): return max(floor, math.ceil(MIN_SHARE * n_scorable - 1e-9))


def region_truth(truth, resorts, k, need):
    """first day -> region mean total, every window Nov-Apr with enough resorts."""
    out = {}
    for s in sorted({d for r in resorts for d in truth.get(r, {})}):
        if s.month not in (11, 12, 1, 2, 3, 4) or (s + timedelta(N_DAYS - 1)).month == 5:
            continue
        v = [x for r in resorts if (x := six(truth, r, s, k)) is not None]
        if len(v) >= need:
            out[s] = float(np.mean(v))
    return out


def clim_rate(rt, s, thr, min_winters=CLIM_MIN_WINTERS, min_windows=CLIM_MIN_WINDOWS):
    wy = winter_of(s)
    n = ev = 0
    ws = set()
    for y in {winter_of(x) for x in rt} - {wy, LIVE}:
        mid = date(y if s.month >= 7 else y + 1, s.month, min(s.day, 28) if s.month == 2 else s.day)
        for i in range(-CLIM_DAYS, CLIM_DAYS + 1):
            v = rt.get(mid + timedelta(i))
            if v is not None:
                n, ev = n + 1, ev + (v >= thr)
                ws.add(y)
    return ev / n if n >= min_windows and len(ws) >= min_winters else None


def member_table(rows):
    """window_totals rows -> {(model, off): {d: {resort: {member: (snow, liq)}}}}; and the full member count per model."""
    t, full = {}, {}
    for m, d, r, mem, off, s, l in rows:
        t.setdefault((m, off), {}).setdefault(d, {}).setdefault(r, {})[mem] = (s, l)
    for (m, _), ds in t.items():
        full[m] = max(full.get(m, 0), max(len(x) for rs in ds.values() for x in rs.values()))
    return t, full


def score_rows(tab, full, truth, resorts, k, thr, off, rt, need, clim_kw=None):
    """One record per issue date with a valid region-window: p, o, c and what it rests on."""
    out = []
    for d in sorted(tab):
        s = d + timedelta(off)
        if s.month not in (11, 12, 1, 2, 3, 4) or (s + timedelta(N_DAYS - 1)).month == 5 or d.month in (10, 5):
            continue
        use = {}
        for r in resorts:
            mem = tab[d].get(r)
            o = six(truth, r, s, k)
            if mem and o is not None and len(mem) >= MIN_MEMBERS * full:
                use[r] = (mem, o)
        if len(use) < need:
            continue
        common = set.intersection(*(set(m) for m, _ in use.values()))
        if len(common) < MIN_MEMBERS * full:
            continue
        c = clim_rate(rt, s, thr, **(clim_kw or {}))
        if c is None:
            continue
        v = np.array([np.mean([use[r][0][m][k] for r in use]) for m in sorted(common)])
        ob = float(np.mean([o for _, o in use.values()]))
        out.append(dict(d=d, s=s, p=float((v >= thr).mean()), n_mem=len(v), med=float(np.median(v)), obs=ob, o=float(ob >= thr), c=c, resorts=sorted(use)))
    return out


def issued_rows(repo: Path):
    """projections.json as issued: the first build of each UTC date whose window is D+5..D+10. -> {D: {resort: {member: (snow,)}}}"""
    lines = subprocess.run(["git", "-C", str(repo), "log", "--reverse", "--format=%H", "--since=2026-11-10", "--", "public/projections.json"],
                           capture_output=True, text=True, check=True).stdout.split()
    if not lines:
        raise SystemExit("no history of public/projections.json: check out with full depth")
    out = {}
    for h in lines:
        p = json.loads(subprocess.run(["git", "-C", str(repo), "show", f"{h}:public/projections.json"], capture_output=True, text=True, check=True).stdout)
        add_issue(out, p)
    return out


def add_issue(out, p):
    D = date.fromisoformat(p["generatedAt"][:10])
    if D < date(2026, 11, 17) or D in out:
        return
    day = {}
    for r, x in p["resorts"].items():
        ds = [y["date"] for y in x.get("days", [])]
        if ds != [(D + timedelta(FIRST_DAY + i)).isoformat() for i in range(N_DAYS)] or not x.get("members"):
            continue
        use = x.get("membersSlr") and all(not y.get("snow") or y.get("snowSlr") for y in x["days"])
        mem = (x["membersSlr"] if use else x["members"]).get("ecmwf_ifs025")
        if mem:
            full = {i: (sum(v), None) for i, v in enumerate(mem) if v and all(isinstance(y, (int, float)) for y in v)}
            if full:
                day[r] = full
    if day:
        out[D] = day


# ---------------------------------------------------------------- report helpers
def f2(x, sign=True): return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else (f"{x:+.2f}" if sign else f"{x:.2f}")


def cell(s): return f"{f2(s['bss'])} ({f2(s['lo'])}..{f2(s['hi'])})" if s["bss"] is not None else f"n/a (n={s['n']})"


def rel_text(rel): return " · ".join(f"{int(a*100)}-{int(min(b,1)*100)}%: n={n}, said {f2(p, 0)}, happened {f2(o, 0)}" for (a, b), (n, p, o) in zip(BINS, rel))


def table(head, rows): return "\n".join(["| " + " | ".join(head) + " |", "|" + "---|" * len(head)] + ["| " + " | ".join(str(x) for x in r) + " |" for r in rows]) + "\n"


def sample(rows, truth, resorts, pairs):
    days = {s + timedelta(i) for r in rows for s in [r["s"]] for i in range(N_DAYS)}
    st = {(pairs[x][1], r["s"] + timedelta(i)) for r in rows for x in r["resorts"] for i in range(N_DAYS)}
    need = min_resorts(len(resorts))
    daily = {}
    for d in days:
        v = [truth[r][d][0] for r in resorts if d in truth.get(r, {})]
        daily[d] = float(np.mean(v)) if len(v) >= need else None
    return dict(windows=len(rows), station_days=len(st), storms=len(storms(daily)), storms_gap1=len(storms(daily, 1)),
                first=str(rows[0]["d"]) if rows else None, last=str(rows[-1]["d"]) if rows else None)


def stretches(rows, L):
    """BSS of every run of L consecutive issue dates with at least STRETCH_SHARE of them present."""
    by, out = {r["d"]: r for r in rows}, []
    for d in sorted(by):
        x = [by[d + timedelta(i)] for i in range(L) if d + timedelta(i) in by]
        if winter_of(d + timedelta(L - 1)) != winter_of(d) or d + timedelta(L - 1) > max(by) or len(x) < STRETCH_SHARE * L:
            continue
        f, c = np.array([(r["p"] - r["o"]) ** 2 for r in x]), np.array([(r["c"] - r["o"]) ** 2 for r in x])
        if c.sum() > 0:
            out.append(bss(f, c))
    return out


def check_alignment(tab, series, resorts):
    """Day-1 member mean water against pillow gain ending on, and starting on, that date."""
    x, end, start = [], [], []
    for d, rs in tab.items():
        for r in resorts:
            if r not in rs:
                continue
            q = [series.get(r, {}).get(d + timedelta(i), {}).get("swe") for i in (0, 1, 2)]
            if None in q:
                continue
            x.append(np.mean([v[1] for v in rs[r].values()])), end.append(max(q[1] - q[0], 0)), start.append(max(q[2] - q[1], 0))
    if len(x) < 100:
        raise SystemExit(f"alignment check has only {len(x)} days")
    e, s = float(np.corrcoef(x, end)[0, 1]), float(np.corrcoef(x, start)[0, 1])
    if not e > s:
        raise SystemExit(f"SNOTEL gains fit the forecast better a day later (end {e:.3f}, start {s:.3f}): the day alignment is wrong")
    return e, s, len(x)


def coverage(series, truth, scorable, pairs):
    """Nov-Apr station-days per winter: with a snow figure / with a pillow reading / with high and low / with the once-a-day reading. No skill."""
    rows = []
    for g, rs in scorable.items():
        for r in rs:
            c = []
            for y in range(2020, LIVE + 1):
                ds = [d for d in series.get(r, {}) if winter_of(d) == y and d.month in (11, 12, 1, 2, 3, 4)]
                n = lambda f: sum(1 for d in ds if f(d))
                c.append(f"{n(lambda d: d in truth.get(r, {}))} / {n(lambda d: 'swe' in series[r][d])} / {n(lambda d: 'temp_max' in series[r][d] and 'temp_min' in series[r][d])} / {n(lambda d: 'temp' in series[r][d])}")
            rows.append((g, r, pairs[r][1], *c))
    return "## Truth coverage: days with snow figure / pillow / high and low / once-a-day temperature, Nov-Apr\n\n" + table(["region", "resort", "station", *(f"{y}-{(y + 1) % 100:02d}" for y in range(2020, LIVE + 1))], rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("archive", type=Path), ap.add_argument("pairs", type=Path), ap.add_argument("out", type=Path)
    ap.add_argument("--mode", choices=("coverage", "counts", "score"), required=True)
    ap.add_argument("--repo", type=Path, default=ROOT)
    ap.add_argument("--stations", choices=("strict", "app"), default="strict", help="app: the station season.json shows for each resort (post hoc check P1)")
    ap.add_argument("--fill", type=Path, help="readings the archive lacks, from fill_awdb.mjs")
    a = ap.parse_args()
    import duckdb
    a.out.mkdir(parents=True, exist_ok=True)
    slr = json.loads((a.repo / "public/slr.json").read_text())
    mid = json.loads((a.repo / "src/data/sf-elevations.json").read_text())
    tz = {r["id"]: r["tz"] for r in json.loads((a.repo / "src/data/resorts.json").read_text())["resorts"]}
    regions = {**REGIONS, **BC}
    pairs = read_pairs(a.pairs, regions)
    if a.stations == "app":
        pairs = app_pairs(json.loads((a.repo / "public/season.json").read_text()))
    scorable = {g: [r for r in rs if r in pairs] for g, rs in regions.items()}
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("SET memory_limit = '12GB'")
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR, mid DOUBLE, a DOUBLE, b DOUBLE, c0 DOUBLE, c1 DOUBLE)")
    con.executemany("INSERT INTO rz VALUES (?, ?, ?, ?, ?, ?, ?)", [(r, tz[r], mid.get(r), *slr_line(slr, r)) for r in pairs])
    if no_mid := [r for r in pairs if r not in mid]:
        raise SystemExit(f"no mid elevation for {no_mid}")
    truth, series, notes = truth_daily(con, a.archive, pairs, tz, slr, json.loads(a.fill.read_text()) if a.fill else None)
    cover = coverage(series, truth, scorable, pairs)
    if a.mode == "coverage":
        print(cover)
        return
    log(f"truth: {len(truth)} resorts, {sum(map(len, truth.values()))} resort-days; Nov-Apr notes {notes}")

    offs = [(FIRST_DAY, N_DAYS, "true"), (FIRST_DAY + 1, N_DAYS, "mdl = 'ecmwf_ifs_ens'"),
            (1, 1, "mdl = 'gefs' AND day BETWEEN DATE '2024-11-01' AND DATE '2025-04-20'")]   # the last: alignment check only
    rows = []
    months = sorted((a.archive / "source=dynamical-ens").glob("month=*"))
    for m in months:
        if m.name[6:] < "2020-11" or m.name[11:] not in ("11", "12", "01", "02", "03", "04"):
            continue
        dynamical_blocks(con, m, slr, mid)
        got = window_totals(con, offs)
        log(f"{m.name}: {len(got):,} member windows")
        rows += got
    openmeteo_blocks(con, a.archive)
    rows += window_totals(con, offs[:1])
    tab, full = member_table(rows)
    del rows
    want = {"ecmwf_ifs_ens": 51, "gefs": 31, "ecmwf_aifs_ens": 51, "om_ecmwf": 51}
    if full != want:
        raise SystemExit(f"members per model {full}, expected {want}")
    e, s_, n = check_alignment({d: v for d, v in tab[("gefs", 1)].items()}, series, [r for g in REGIONS for r in scorable[g]])
    warn = "**POST HOC CHECK P1, run after the scores were seen: the app's own station per resort as truth. Its verdict line decides nothing.**\n\n" if a.stations == "app" else ""
    head = [f"# Hindcast of the ensemble-odds row ({a.mode})\n", warn + "Rules: claude/prereg-ensemble-row-hindcast-2026-12-29.md. Event: region-mean new snow over days D+5..D+10 at or over 30 cm.",
            f"Day alignment: water gain ending on the date r={e:.2f}, a day later r={s_:.2f} (n={n}). Truth notes (Nov-Apr station-days, all winters): {notes}.\n"]
    issued = issued_rows(a.repo)
    log(f"issued rows: {len(issued)} days")

    def run(model, g, k=0, thr=30.0, off=FIRST_DAY, tr=truth, floor=MIN_RESORTS, clim_kw=None, tabx=None):
        rs = scorable[g]
        if len(rs) < floor:
            return []
        need = min_resorts(len(rs), floor)
        key = (g, k, id(tr))
        if key not in rts:
            rts[key] = region_truth(tr, rs, k, need)
        return score_rows(tab[(model, off)] if tabx is None else tabx, full[model] if tabx is None else 51, tr, rs, k, thr, off, rts[key], need, clim_kw)
    rts = {}
    W = lambda rows, y: [r for r in rows if winter_of(r["d"]) == y]
    US = list(REGIONS)
    ec = {g: run("ecmwf_ifs_ens", g) for g in US}
    ge = {g: run("gefs", g) for g in US}
    ai = {g: run("ecmwf_aifs_ens", g) for g in US}
    liv = {g: run("om_ecmwf", g, tabx=issued) for g in US}
    om = {g: run("om_ecmwf", g) for g in US}

    # ---- samples (both modes)
    p = head + ["## Samples\n"]
    srows, meta = [], {}
    for g in US:
        nst = len({pairs[r][1] for r in scorable[g]})
        for lab, x in [("ECMWF 2025-26 (judged)", W(ec[g], TEST)), ("ECMWF 2024-25", W(ec[g], FIT)), ("GEFS six winters", [r for r in ge[g] if winter_of(r["d"]) < LIVE]),
                       ("AIFS 2025-26", W(ai[g], TEST)), ("Issued row, live", liv[g]), ("Open-Meteo members, live", om[g]), ("ECMWF dynamical, live", W(ec[g], LIVE))]:
            sm = sample(x, truth, scorable[g], pairs)
            meta[(g, lab)] = sm
            srows.append((g, f"{len(scorable[g])} of {len(regions[g])} ({nst} stations)", lab, sm["windows"], sm["station_days"], sm["storms"], sm["storms_gap1"], sm["first"], sm["last"]))
    p += [table(["region", "scorable resorts", "set", "windows", "station-days", "storm cycles", "same, 1-day gap", "first issue", "last issue"], srows),
          "Scorable resorts: " + "; ".join(f"{g}: {', '.join(scorable[g])}" for g in regions) + "\n"]
    result = {"mode": a.mode, "samples": {f"{g}|{l}": v for (g, l), v in meta.items()}}
    if a.mode == "score":
        p += score_report(run, W, US, ec, ge, ai, liv, om, meta, truth, scorable, con, a, tab, result)
    txt = "\n".join(p) + "\n"
    (a.out / "ensrow_report.md").write_text(txt)
    (a.out / "ensrow_result.json").write_text(json.dumps(result, indent=1, default=str) + "\n")
    if a.mode == "score":
        with open(a.out / "ensrow_windows.csv", "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["set", "region", "issue_date", "first_day", "members", "p", "median_cm", "observed_cm", "event", "climatology", "resorts"])
            for lab, src in (("ecmwf", ec), ("gefs", ge), ("aifs", ai), ("issued", liv), ("open-meteo", om)):
                for g in US:
                    for r in src[g]:
                        w.writerow([lab, g, r["d"], r["s"], r["n_mem"], f"{r['p']:.4f}", f"{r['med']:.1f}", f"{r['obs']:.2f}", int(r["o"]), f"{r['c']:.4f}", len(r["resorts"])])
    print(txt)


def pool_models(sets):
    """Equal weight per model on the windows all of them have."""
    by = [{r["d"]: r for r in s} for s in sets]
    ds = sorted(set.intersection(*(set(b) for b in by)))
    return [{**by[0][d], "p": float(np.mean([b[d]["p"] for b in by]))} for d in ds]


def diff_range(a, b):
    """BSS(a) - BSS(b) on the same issue dates."""
    x, y = {r["d"]: r for r in a}, {r["d"]: r for r in b}
    ds = [d for d in sorted(set(x) & set(y)) if x[d]["o"] == y[d]["o"]]
    if len(ds) < 2:
        return None, None, None, len(ds)
    o, c = np.array([x[d]["o"] for d in ds]), np.array([x[d]["c"] for d in ds])
    num = (np.array([y[d]["p"] for d in ds]) - o) ** 2 - (np.array([x[d]["p"] for d in ds]) - o) ** 2
    return (*ratio_range(num, (c - o) ** 2), len(ds))


def score_report(run, W, US, ec, ge, ai, liv, om, meta, truth, scorable, con, a, tab, result):
    p = ["## Verdict per region (raw odds, ECMWF, held-out 2025-26)\n"]
    vr, lines = [], []
    for g in US:
        t = W(ec[g], TEST)
        s = skill(t)
        ls = skill(liv[g])
        L = (liv[g][-1]["d"] - liv[g][0]["d"]).days + 1 if liv[g] else 0
        st = stretches([r for r in ec[g] if winter_of(r["d"]) in (FIT, TEST)], L) if L else []
        q = (float(np.percentile(st, 5)), float(np.percentile(st, 95))) if st else (None, None)
        c1 = meta[(g, "ECMWF 2025-26 (judged)")]["storms"] >= MIN_STORMS
        c2 = s["lo"] is not None and s["lo"] > 0
        c3 = bool(st) and ls["n"] >= MIN_LIVE and ls["bss"] is not None and ls["bss"] >= q[0]
        judged = len(scorable[g]) >= MIN_RESORTS
        verdict = "NOT JUDGED" if not judged else "PASS" if c1 and c2 and c3 else "FAIL"
        result.setdefault("verdict", {})[g] = dict(verdict=verdict, storms_ok=c1, bss_ok=c2, live_ok=c3, skill=s, live=ls, stretch_days=L, stretches=len(st), stretch_range=q)
        yn = lambda b: "yes" if b else "NO"
        vr.append((g, meta[(g, "ECMWF 2025-26 (judged)")]["storms"], f"{s['n']} / {s['events']}", cell(s), f"{cell(ls)}, n={ls['n']}", f"{f2(q[0])}..{f2(q[1])} ({len(st)} stretches of {L} d)",
                   f"{yn(c1)} / {yn(c2)} / {yn(c3)}" + (" (live above the range: flag)" if c3 and ls["bss"] > q[1] else ""), f"**{verdict}**"))
        lines.append(f"- {g}, 2025-26: {rel_text(reliability(t))}. Mean odds {f2(s.get('mean_p'), 0)}, happened {f2(s.get('base'), 0)}, climatology {f2(s.get('clim'), 0)}.")
        lines.append(f"- {g}, live row as issued: {rel_text(reliability(liv[g]))}.")
    p += [table(["region", "storm cycles", "windows / events", "BSS (90% range)", "live row BSS", "hindcast in stretches as long", "storms / BSS / live", "verdict"], vr), "### Reliability\n", *lines, ""]

    # ---- calibration (section 6)
    p += ["## Calibration (one fit for all four regions)\n"]
    fit = [r for g in US for r in W(ec[g], FIT)]
    cal = {}
    for form in FORMS:
        lvl = 5.0 if form == "spread" else 2.5
        w = cal_fit(fit, form)
        reg = {g: [{**r, "q": float(q)} for r, q in zip(W(ec[g], TEST), cal_apply(w, W(ec[g], TEST)))] if W(ec[g], TEST) else [] for g in US}
        gp = pooled_gain([r for g in US for r in reg[g]], lvl)
        rg = {g: pooled_gain(reg[g], lvl) for g in US if len(reg[g]) > 1}
        gall = [r for g in US for r in ge[g] if winter_of(r["d"]) < LIVE]
        ws, held, better = sorted({winter_of(r["d"]) for r in gall}), [], 0
        per = []
        for y in ws:
            te = [r for r in gall if winter_of(r["d"]) == y]
            wy = cal_fit([r for r in gall if winter_of(r["d"]) != y], form)
            te = [{**r, "q": float(q)} for r, q in zip(te, cal_apply(wy, te))]
            held += te
            num = sum((r["p"] - r["o"]) ** 2 - (r["q"] - r["o"]) ** 2 for r in te) / sum((r["c"] - r["o"]) ** 2 for r in te)
            better += num > 0
            per.append(f"{y}-{(y + 1) % 100:02d} {num:+.3f}")
        gl = pooled_gain(held, lvl)
        ok = (gp[1] > 0, sum(v[0] < 0 for v in rg.values()) <= 1, gl[1] > 0 and better >= len(ws) - 1)
        cal[form] = dict(coef=w, pooled=gp, regions=rg, gefs=gl, gefs_better=better, ok=ok, rows=reg)
        p += [f"**{form}** logit q = {w[0]:.3f} + {w[1]:.3f} logit p (fit on {len(fit)} windows of 2024-25). ECMWF 2025-26 gain in BSS {gp[0]:+.3f} ({gp[1]:+.3f}..{gp[2]:+.3f}).",
              "Regions: " + "; ".join(f"{g} {v[0]:+.3f} ({v[1]:+.3f}..{v[2]:+.3f})" for g, v in rg.items()) + ".",
              f"GEFS leave one winter out: {gl[0]:+.3f} ({gl[1]:+.3f}..{gl[2]:+.3f}), better in {better} of {len(ws)} ({', '.join(per)}).",
              f"Conditions 1/2/3: {' / '.join('yes' if x else 'NO' for x in ok)}. Low end shown at {lvl}%.\n"]
        crow = []
        for g in US:
            if reg[g]:
                cs = skill([{**r, "p": r["q"]} for r in reg[g]])
                result.setdefault("calibrated", {}).setdefault(form, {})[g] = cs
                crow.append((g, cell(cs), rel_text(reliability(reg[g], "q"))))
        p += [table(["region", "calibrated BSS 2025-26", "reliability"], crow)]
    chosen = next((f for f in FORMS if all(cal[f]["ok"])), None)
    result["calibration"] = {f: {k: v for k, v in c.items() if k != "rows"} for f, c in cal.items()} | {"chosen": chosen}
    p += [f"**Calibration rule: {'use ' + chosen if chosen else 'keep raw odds (neither form meets all three conditions)'}.**\n"]

    # ---- exploratory (section 7)
    X = result["exploratory"] = {}
    def put(name, g, s): X.setdefault(name, {})[g] = s; return cell(s)
    p += ["# Exploratory: cannot change any verdict above\n", "## (a) Winter to winter, and other models\n"]
    ys = list(range(2020, 2026))
    p += [table(["GEFS alone", *US], [(f"{y}-{(y+1) % 100:02d}", *(put(f"gefs {y}", g, skill(W(ge[g], y))) for g in US)) for y in ys]
                + [("all six", *(put("gefs all", g, skill([r for r in ge[g] if winter_of(r["d"]) < LIVE])) for g in US))]),
          table(["ECMWF alone", *US], [("2024-25", *(put("ecmwf 2024", g, skill(W(ec[g], FIT))) for g in US)), ("2025-26", *(cell(skill(W(ec[g], TEST))) for g in US)),
                                       ("both", *(put("ecmwf both", g, skill([r for r in ec[g] if winter_of(r["d"]) < LIVE])) for g in US))])]
    mix = []
    for lab, f in (("AIFS alone", lambda g: pool_models([W(ai[g], TEST)]) if W(ai[g], TEST) else []), ("GEFS alone", lambda g: W(ge[g], TEST)),
                   ("ECMWF+GEFS", lambda g: pool_models([W(ec[g], TEST), W(ge[g], TEST)])), ("ECMWF+GEFS+AIFS", lambda g: pool_models([W(ec[g], TEST), W(ge[g], TEST), W(ai[g], TEST)]))):
        cells = []
        for g in US:
            x = f(g)
            d = diff_range(x, W(ec[g], TEST))
            X.setdefault("minus ecmwf", {}).setdefault(lab, {})[g] = d
            cells.append(f"{put(lab, g, skill(x))}; vs ECMWF {f2(d[0])} ({f2(d[1])}..{f2(d[2])}), n={d[3]}")
        mix.append((lab, *cells))
    p += [table(["2025-26", *US], mix), "## (b) BC and border Rockies (one other winter as reference)\n"]
    kw = dict(min_winters=1, min_windows=20)
    bcr = {m: run(m, "BC", floor=2, clim_kw=kw) for m in ("ecmwf_ifs_ens", "gefs", "ecmwf_aifs_ens")}
    p += [f"Scorable: {', '.join(scorable['BC']) or 'none'}.\n", table(["model", "2024-25", "2025-26"], [(m, *(put(f"bc {m} {y}", "BC", s := skill(W(x, y))) + f", n={s['n']}, events {s['events']}" for y in (FIT, TEST))) for m, x in bcr.items()]),
          "## (c) This season: the app's feed against dynamical.org's copy, same windows\n"]
    cr = []
    for g in US:
        o_, e_ = {r["d"]: r for r in om[g]}, {r["d"]: r for r in W(ec[g], LIVE)}
        ds = sorted(set(o_) & set(e_))
        d = diff_range([o_[x] for x in ds], [e_[x] for x in ds])
        dp = [o_[x]["p"] - e_[x]["p"] for x in ds]
        dm = [o_[x]["med"] / e_[x]["med"] for x in ds if e_[x]["med"] > 1]
        iv = {r["d"]: r for r in liv[g]}
        di = [iv[x]["p"] - o_[x]["p"] for x in iv if x in o_]
        cr.append((g, len(ds), put("live om", g, skill([o_[x] for x in ds])), put("live dyn", g, skill([e_[x] for x in ds])), f"{f2(d[0])} ({f2(d[1])}..{f2(d[2])})",
                   f"{f2(float(np.mean(dp)) if dp else None)}, mean size {f2(float(np.mean(np.abs(dp))) if dp else None, 0)}", f2(float(np.median(dm)) if dm else None, 0),
                   f"{f2(float(np.mean(di)) if di else None)}, mean size {f2(float(np.mean(np.abs(di))) if di else None, 0)} (n={len(di)})", cell(skill(om[g])) + f", n={len(om[g])}"))
    p += [table(["region", "shared windows", "Open-Meteo BSS", "dynamical BSS", "difference", "odds gap (OM minus dyn)", "median snow OM / dyn", "issued row minus OM archive", "all Open-Meteo windows"], cr),
          "## (d) NOHRSC snowfall analysis as truth (cm, one other winter as reference)\n"]
    nt = nohrsc_daily(con, a.archive, {r for g in US for r in scorable[g]})
    nr = []
    for g in US:
        x = run("ecmwf_ifs_ens", g, tr=nt, clim_kw=kw)
        by = {r["d"]: r for r in ec[g]}
        both = [(r["obs"], by[r["d"]]["obs"]) for r in x if r["d"] in by]
        ratio = sum(v for v, _ in both) / sum(v for _, v in both) if both and sum(v for _, v in both) else None
        agree = float(np.mean([(u >= 30) == (v >= 30) for u, v in both])) if both else None
        nr.append((g, *(put(f"nohrsc {y}", g, s := skill(W(x, y))) + f", n={s['n']}, events {s['events']}" for y in (FIT, TEST)), f2(ratio, 0), f2(agree, 0)))
    p += [table(["region", "ECMWF 2024-25", "ECMWF 2025-26", "NOHRSC / SNOTEL snow", "same yes/no"], nr)]
    for tag, lab, kwv in (("e", "15 cm instead of 30", dict(thr=15.0)), ("f", "24 mm of water instead of 30 cm", dict(k=1, thr=24.0)), ("g", "run one day older (D+6..D+11)", dict(off=FIRST_DAY + 1))):
        x = {g: run("ecmwf_ifs_ens", g, **kwv) for g in US}
        p += [f"## ({tag}) {lab}\n", table(["ECMWF", *US], [(y_, *(put(f"{lab} {y_}", g, s := skill(W(x[g], y))) + f", events {s['events']}/{s['n']}" for g in US)) for y_, y in (("2024-25", FIT), ("2025-26", TEST))]),
              "Reliability 2025-26: " + "; ".join(f"{g}: {rel_text(reliability(W(x[g], TEST)))}" for g in US) + "\n"]
    # bias of amounts: does the row run dry or wet?
    p += ["## Amounts: median member against what fell (region mean, all windows)\n",
          table(["model, winter", *US], [(f"{lab} {y}-{(y + 1) % 100:02d}", *(f2(sum(r["med"] for r in W(src[g], y)) / max(sum(r["obs"] for r in W(src[g], y)), 1e-9), 0) if W(src[g], y) else "n/a" for g in US))
                                        for lab, src, y in (("ECMWF", ec, FIT), ("ECMWF", ec, TEST), ("GEFS", ge, FIT), ("GEFS", ge, TEST), ("AIFS", ai, TEST), ("Issued row", liv, LIVE))])]
    return p


if __name__ == "__main__":
    main()
