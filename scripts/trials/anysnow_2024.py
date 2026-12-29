#!/usr/bin/env python3
"""Any-snow check on February to April 2024: frozen model, frozen rules, ONE score. Rules: claude/prereg-any-snow-2024-2026-12-29.md
and scripts/trials/anysnow_2024.json (this file reads its numbers from there).

    fit     <pairs.parquet> <blend.json> <archiveDir> <outDir>   November's model fitted on BOTH old winters -> model, stations
    parity  <pairs.parquet> <archiveDir>                         does `table` rebuild the old winters' rows? (no 2024 row)
    error   <pairs.parquet> <blend.json>                         expected storm error from the same dates of the old winters. No gain is printed
    smoke   <archiveDir> <pulledDir>                             does the pull script bring back January 2025 as the archive holds it?
    score   <archiveDir> <pulledDir> <blend.json> <out.json>     the one score. Refuses if a result is already recorded

2023-24 is read by `score` only, and only 4 February to 30 April 2024 at the frozen mid stations. Nothing is read by height.
"""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import old_winters as T  # noqa: E402

EM, SRC = T.EM, T.B.SOURCE
RULES, MODEL, STATIONS = HERE / "anysnow_2024.json", HERE / "anysnow_2024_model.json", HERE / "anysnow_2024_stations.json"
READ, WINDOW = ("2024-02-04", "2024-04-30"), ("2024-02-06", "2024-04-30")
MAX_GAIN = 150.0
PAIRS_BEFORE = "2026-11-30"      # the saved pairs were built that day: a gauge reading fetched later may have been edited by NRCS since
T975 = {2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228, 11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131,
        16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086}


def sha(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def table(files: list[str], stations: list[dict], out: str, dates: list[tuple[str, str]]) -> None:
    """Archive rows -> one row per model, station, day and lead, the way scripts/verify/build.py does it: 6-hour blocks split over
    local days pro rata, a day counts only when fully covered; temperature weighted by the water of each block; the gauge's gain
    is that date's snow-water reading minus the date before's (the end-of-day reading build.py settles on with real data; fixed here), below 0 set to 0, above 150 mm missing, a missing reading missing."""
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    con.register("sdf", pd.DataFrame(stations)); con.execute("CREATE TABLE s AS SELECT * FROM sdf")
    span = " OR ".join(f"local_date BETWEEN DATE '{a}' AND DATE '{b}'" for a, b in dates)
    con.execute(f"CREATE VIEW raw AS SELECT * FROM read_parquet({files}, union_by_name = true, hive_partitioning = false)")
    con.execute(f"""CREATE TABLE blk AS SELECT r.resort_id, s.tz, r.model, CAST(regexp_extract(r.period_label, '(\\d+)$', 1) AS INT) AS lead, r.variable,
          r.valid_start, r.valid_end, r.value FROM raw r JOIN s USING (resort_id)
        WHERE r.source = '{SRC}' AND r.kind = 'forecast' AND r.variable IN ('precip', 'temp_min', 'temp_max') AND r.value IS NOT NULL
          AND coalesce(r.tier, 'mid') = 'mid'
        QUALIFY row_number() OVER (PARTITION BY r.resort_id, r.model, r.period_label, r.variable, r.valid_start, r.valid_end ORDER BY r.fetched_at DESC) = 1""")
    con.execute("""CREATE TABLE fc AS WITH x AS (SELECT *, CAST(unnest(generate_series(
            CAST(CAST(timezone(tz, valid_start) AS DATE) AS TIMESTAMP), CAST(CAST(timezone(tz, valid_end - INTERVAL 1 SECOND) AS DATE) AS TIMESTAMP), INTERVAL 1 DAY)) AS DATE) AS local_date
            FROM blk WHERE variable = 'precip' AND lead BETWEEN 1 AND 7),
          y AS (SELECT *, timezone(tz, CAST(local_date AS TIMESTAMP)) AS a, timezone(tz, CAST(local_date AS TIMESTAMP) + INTERVAL 1 DAY) AS z FROM x)
        SELECT resort_id, model, lead, local_date, sum(value * epoch(least(valid_end, z) - greatest(valid_start, a)) / epoch(valid_end - valid_start)) AS fc_amount
        FROM y GROUP BY ALL HAVING sum(epoch(least(valid_end, z) - greatest(valid_start, a))) >= any_value(epoch(z - a)) - 36""")
    con.execute("""CREATE TABLE ft AS WITH b AS (SELECT resort_id, tz, model, lead, valid_start, avg(CASE WHEN variable <> 'precip' THEN value END) AS t,
            max(CASE WHEN variable = 'precip' THEN value END) AS p FROM blk GROUP BY ALL)
        SELECT resort_id, model, lead, CAST(timezone(tz, valid_start + INTERVAL 3 HOUR) AS DATE) AS local_date,
          coalesce(sum(p * t) / nullif(sum(CASE WHEN t IS NOT NULL THEN p END), 0), avg(t)) AS fc_temp_c FROM b GROUP BY ALL""")
    con.execute(f"""CREATE TABLE ob AS WITH d AS (SELECT s.resort_id, CAST(timezone(s.tz, r.valid_start + INTERVAL 1 HOUR) AS DATE) AS local_date, r.value
            FROM raw r JOIN s USING (station_id) WHERE r.source = 'snotel' AND r.kind = 'observation' AND r.period_label = 'daily' AND r.variable = 'swe'
              AND r.value IS NOT NULL
            QUALIFY row_number() OVER (PARTITION BY s.resort_id, r.valid_start ORDER BY r.fetched_at DESC) = 1),
          g AS (SELECT resort_id, local_date, CASE WHEN datediff('day', lag(local_date) OVER w, local_date) = 1 THEN value - lag(value) OVER w END AS g
            FROM d WINDOW w AS (PARTITION BY resort_id ORDER BY local_date))
        SELECT resort_id, local_date, greatest(g, 0) AS obs FROM g WHERE g IS NOT NULL AND g <= {MAX_GAIN}""")
    con.execute(f"""COPY (SELECT '{SRC}' AS source, '{SRC}:' || model AS source_label, s.region, resort_id, local_date, lead AS lead_day, 'test' AS split, 'liquid' AS space,
          'strict' AS pair_quality, 'mid' AS tier, fc_amount, fc_temp_c, obs FROM fc JOIN s USING (resort_id) LEFT JOIN ft USING (resort_id, model, lead, local_date)
          JOIN ob USING (resort_id, local_date) WHERE {span}) TO '{out}' (FORMAT parquet)""")


def archive(d: str, months: list[str]) -> list[str]:
    f = [str(p) for src in (SRC, "snotel") for m in months for p in Path(d).glob(f"source={src}/month={m}*/*.parquet")]
    if not f:
        raise SystemExit("no archive files")
    return f


def every_month() -> list[str]:
    return [str(p)[:7] for a, b in T.WINTERS.values() for p in pd.period_range(a, b, freq="M")]


def fit(pairs: str, blend_json: str, arch: str, out_dir: str) -> None:
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as t:
        T.old_only(pairs, f"{t}/o.parquet")
        df = EM.load(f"{t}/o.parquet", blend_json)
    T.refuse(df["local_date"].drop_duplicates(), "the fitting table")
    m = EM.fit_event(df, T.SNOWY)["groups"]["1-3"]
    st = {k: (v.tolist() if isinstance(v, np.ndarray) else v) for k, v in m["st"].items()}
    doc = {"what": "event_model.py method 2, 2.5 mm, days 1-3, fitted on winters 2024-25 and 2025-26 together", "pairs_sha256": sha(pairs), "blend_sha256": sha(blend_json),
           "rows": len(df), "names": m["names"], "w": m["w"].tolist(), "st": st, "cuts": m["cuts"]}
    (out / "model.json").write_text(json.dumps(doc, indent=1) + "\n")
    con = duckdb.connect()
    days = " OR ".join(f"local_date BETWEEN DATE '{a}' AND DATE '{b}'" for a, b in T.WINTERS.values())
    s = con.execute(f"""SELECT resort_id, region, station_id, any_value(station_km) station_km, any_value(station_delev_m) station_delev_m, truth_source, count(DISTINCT local_date) AS n
        FROM read_parquet('{pairs}') WHERE source = '{SRC}' AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid' AND obs IS NOT NULL
          AND region NOT IN {T.OUT_REGIONS} AND ({days}) GROUP BY ALL ORDER BY resort_id""").df()
    pt = con.execute(f"""SELECT resort_id, mode(elevation_m) AS elevation_m, count(DISTINCT elevation_m) AS heights FROM read_parquet({archive(arch, every_month())}, union_by_name = true, hive_partitioning = false)
        WHERE source = '{SRC}' GROUP BY 1""").df()
    app = {r["id"]: r for r in json.loads((HERE.parents[1] / "src/data/resorts.json").read_text())["resorts"]}
    s = s.merge(pt, on="resort_id", how="left")
    rows = []
    for r in s.itertuples():
        a = app[r.resort_id]; lat, lon = (a.get("nws") or a.get("latlon"))
        rows.append({"resort_id": r.resort_id, "region": r.region, "tz": a["tz"], "station_id": r.station_id, "km": round(float(r.station_km), 2), "delev_m": round(float(r.station_delev_m)),
                     "lat": lat, "lon": lon, "elevation_m": None if pd.isna(r.elevation_m) else int(r.elevation_m), "heights_seen": int(r.heights), "days_held": int(r.n), "truth": r.truth_source})
    keep = [r for r in rows if r["truth"] == "snotel"]
    (out / "stations.json").write_text(json.dumps({"scored": keep, "left_out": [r for r in rows if r["truth"] != "snotel"]}, indent=1) + "\n")
    print(f"rows {len(df)}; stations scored {len(keep)}, left out {len(rows) - len(keep)}; model sha256 {sha(out / 'model.json')}")


def parity(pairs: str, arch: str) -> None:
    st = json.loads(STATIONS.read_text())["scored"]
    with tempfile.TemporaryDirectory() as t:
        T.old_only(pairs, f"{t}/o.parquet")
        table(archive(arch, every_month()), st, f"{t}/n.parquet", list(T.WINTERS.values()))
        con = duckdb.connect()
        ids = tuple(s["resort_id"] for s in st)
        q = con.execute(f"""WITH o AS (SELECT * FROM read_parquet('{t}/o.parquet') WHERE source = '{SRC}' AND lead_day BETWEEN 1 AND 7 AND resort_id IN {ids}),
              n AS (SELECT * FROM read_parquet('{t}/n.parquet'))
            SELECT count(o.obs), count(n.obs), count(*) FILTER (WHERE o.obs IS NOT NULL AND n.obs IS NOT NULL),
              count(*) FILTER (WHERE abs(o.fc_amount - n.fc_amount) > 0.01), count(*) FILTER (WHERE abs(o.obs - n.obs) > 0.01),
              count(*) FILTER (WHERE abs(o.fc_temp_c - n.fc_temp_c) > 0.05 OR (o.fc_temp_c IS NULL) <> (n.fc_temp_c IS NULL) AND o.obs IS NOT NULL AND n.obs IS NOT NULL)
            FROM o FULL JOIN n USING (source_label, resort_id, local_date, lead_day)""").fetchone()
        odd = con.execute(f"""SELECT DISTINCT o.resort_id, o.local_date, round(o.obs, 2), round(n.obs, 2) FROM read_parquet('{t}/o.parquet') o JOIN read_parquet('{t}/n.parquet') n
            USING (source_label, resort_id, local_date, lead_day) WHERE abs(o.obs - n.obs) > 0.01 ORDER BY 1, 2""").fetchall()
        sta = {x["resort_id"]: x["station_id"] for x in st}
        old = [f"{r} {d}" for r, d, *_ in odd if con.execute(f"""SELECT count(*) FROM (SELECT valid_start, max(fetched_at) f FROM read_parquet({archive(arch, every_month())}, union_by_name = true, hive_partitioning = false)
            WHERE source = 'snotel' AND variable = 'swe' AND station_id = '{sta[r]}' AND CAST(valid_start AS DATE) BETWEEN DATE '{d}' - 1 AND DATE '{d}' + 1 GROUP BY 1) WHERE f < TIMESTAMPTZ '{PAIRS_BEFORE} 00:00:00+00'""").fetchone()[0]]
        print(f"gauge days that differ (saved, rebuilt): {len(odd)}: " + "; ".join(f"{a} {b} {c} {d}" for a, b, c, d in odd[:40]) + f". Not explained by a later fetch: {old or 'none'}")
    print("rows in the saved pairs %d, rebuilt %d, in both %d; differ: water %d, gauge %d, temperature %d" % q)
    if q[2] < 0.999 * max(q[0], q[1]) or max(q[3], q[5]) > 0.001 * q[2] or q[4] > 0.005 * q[2] or old:
        raise SystemExit("PARITY FAILED")
    print("PARITY OK")


def smoke(arch: str, pulled: str) -> None:
    """The pull script, asked for January 2025, must bring back what the archive already holds."""
    a = archive(arch, ["2025-01"]); b = [str(p) for p in Path(pulled).rglob("*.parquet")]
    q = duckdb.connect().execute(f"""WITH k AS (SELECT resort_id, model, period_label, variable, valid_start, value FROM read_parquet({b}, hive_partitioning = false)),
          o AS (SELECT resort_id, model, period_label, variable, valid_start, arg_max(value, fetched_at) AS value FROM read_parquet({a}, union_by_name = true, hive_partitioning = false)
                WHERE source = '{SRC}' GROUP BY ALL)
        SELECT model, count(*), count(o.value), count(*) FILTER (WHERE abs(o.value - k.value) > 0.05), coalesce(max(abs(o.value - k.value)), 0),
          coalesce(sum(k.value) FILTER (WHERE variable = 'precip') / nullif(sum(o.value) FILTER (WHERE variable = 'precip'), 0), 1) FROM k LEFT JOIN o USING (resort_id, model, period_label, variable, valid_start) GROUP BY 1 ORDER BY 1""").fetchall()
    for r in q:
        print("pull check, January 2025, %s: rows %d, also in the archive %d, different %d, largest difference %.2f, water now / then %.3f" % r)
    # GEM's own history at Open-Meteo has moved since it was archived (known since run 45475246392, test B: 76% of blocks equal), so it is printed, not judged
    if len(q) != 3 or any(r[2] < 0.99 * r[1] or (r[3] > 0.01 * r[1] and r[0] != "gem_seamless") for r in q):
        raise SystemExit("PULL CHECK FAILED")
    print("PULL CHECK OK")


def arms(df: pd.DataFrame, mdl: dict) -> tuple[pd.DataFrame, float]:
    """Trial and comparator on one scale, exactly as old_winters.arm_event does it."""
    x = df[df.lead.isin(T.DAYS)].copy()
    p, calls = EM.apply_event(x, {"groups": {"1-3": mdl, "4-7": mdl}}, T.SNOWY)
    cut = np.array([mdl["cuts"].get(r, mdl["cuts"]["pooled"]) for r in x.region])
    score = np.log(p / (1 - p)) - np.log(cut / (1 - cut))
    rank = np.empty(len(x), int); rank[np.lexsort((score, calls))] = np.arange(len(x))
    x["blend"] = x["bl"]; x["trial"] = np.sort(x["bl"].to_numpy())[rank]; x["p"] = p
    return x, float(np.sort(x["bl"].to_numpy())[::-1][int(calls.sum()) - 1])


def model() -> dict:
    d = json.loads(MODEL.read_text()); st = dict(d["st"])
    st["mu"], st["sd"] = np.array(st["mu"]), np.array(st["sd"])
    return {"w": np.array(d["w"]), "names": d["names"], "st": st, "cuts": d["cuts"]}


def judge(x: pd.DataFrame, t: float, seed: int, draws: int) -> dict:
    """Gain at equal calls with three 95% ranges: whole storms, 7-day blocks, and leave-one-storm-out with the t value for few storms."""
    a, b, o, st = x.trial.to_numpy(), x.blend.to_numpy(), x.obs.to_numpy() >= T.SNOWY, pd.factorize(x.storm)[0]
    S = int(st.max()) + 1; rng = np.random.default_rng(seed)
    g, se = T.jack(a, b, o, st, S, t)
    r = {}
    for name, blk in (("storms", st), ("weeks", (x.local_date - x.local_date.min()).dt.days.to_numpy() // 7)):
        u, inv = np.unique(blk, return_inverse=True)
        d = np.concatenate([T.gains(a, b, o, np.stack([np.bincount(rng.integers(0, len(u), len(u)), minlength=len(u)) for _ in range(100)]).astype(float)[:, inv], t)
                            for _ in range(draws // 100)])
        r[name] = [float(v) for v in np.percentile(d, [2.5, 97.5])]
        r[name + "_n"] = len(u)
    q = T975.get(S - 1, 2.086 if S > 21 else float("inf"))
    r["leave_one_out"] = [g - q * se, g + q * se]
    ks = ("storms", "weeks", "leave_one_out")
    return {"gain": g, "error": se, "ranges": {k: r[k] for k in ks}, "lo": min(r[k][0] for k in ks), "hi": max(r[k][1] for k in ks), "storms": S, "weeks": r["weeks_n"]}


def outcome(r: dict, n: dict, need: dict) -> str:
    short = [k for k, v in need.items() if n[k] < v]
    if short:
        return "NOT ENOUGH DATA (" + ", ".join(f"{k} {n[k]} of {need[k]}" for k in short) + ")"
    return "PASS" if r["lo"] > 0 else "WORSE" if r["hi"] < 0 else "NO ANSWER"


def error(pairs: str, blend_json: str) -> None:
    ru = json.loads(RULES.read_text())
    with tempfile.TemporaryDirectory() as t:
        T.old_only(pairs, f"{t}/o.parquet")
        ev = T.arm_event(f"{t}/o.parquet", blend_json); st = T.storms(f"{t}/o.parquet", ru["storm_share"], ru["storm_gap_days"])
    ids = {s["resort_id"] for s in json.loads(STATIONS.read_text())["scored"]}
    for w, (x, _) in ev.items():
        x = T.with_storms(x[x.resort_id.isin(ids) & (x.local_date >= f"{w + 1}{WINDOW[0][4:]}") & (x.local_date <= f"{w + 1}{WINDOW[1][4:]}")], st)
        thr = ev[w][1]
        r = judge(x, thr, ru["seed"], ru["draws"])
        half = {k: round((v[1] - v[0]) / 2, 4) for k, v in r["ranges"].items()}
        print(f"6 February to 30 April {w + 1}: storms {r['storms']}, weeks {r['weeks']}, rows {len(x)}, error {r['error']:.4f}, half-width of each range {half}, of the widest {(r['hi'] - r['lo']) / 2:.4f}")


def score(arch: str, pulled: str, blend_json: str, out: str) -> None:
    ru = json.loads(RULES.read_text())
    if ru.get("result") or Path(out).exists():
        raise T.Refused("REFUSED: this check has been scored. It is never scored twice")
    for f, want in ru["pinned"].items():
        if sha(HERE.parents[1] / f) != want:
            raise T.Refused(f"REFUSED: {f} is not the frozen file")
    if sha(blend_json) != ru["pinned"]["public/blend.json"]:
        raise T.Refused("REFUSED: another blend.json")
    st = json.loads(STATIONS.read_text())["scored"]
    files = [str(p) for p in Path(arch).glob("source=snotel/month=2024-0[2-5]*/*.parquet")] + [str(p) for p in Path(pulled).rglob("*.parquet")]
    with tempfile.TemporaryDirectory() as t:
        table(files, st, f"{t}/n.parquet", [READ])
        df = EM.load(f"{t}/n.parquet", blend_json)
        df = df[(df.local_date >= WINDOW[0]) & (df.local_date <= WINDOW[1])]
        duckdb.connect().execute(f"COPY (SELECT * FROM read_parquet('{t}/n.parquet') WHERE local_date BETWEEN DATE '{WINDOW[0]}' AND DATE '{WINDOW[1]}') TO '{t}/w.parquet' (FORMAT parquet)")
        storms = T.storms(f"{t}/w.parquet", ru["storm_share"], ru["storm_gap_days"])
    x, thr = arms(df, model()); x = T.with_storms(x, storms)
    r = judge(x, thr, ru["seed"], ru["draws"])
    want = len(st) * ((pd.Timestamp(WINDOW[1]) - pd.Timestamp(WINDOW[0])).days + 1) * len(T.DAYS)
    n = {"storms": r["storms"], "weeks": r["weeks"], "stations": int(x.resort_id.nunique()), "usable_percent": 100 * len(x) / want}
    a, b, o = x.trial.to_numpy(), x.blend.to_numpy(), x.obs.to_numpy() >= T.SNOWY
    r |= {"counts": n, "rows": len(x), "events": int(o.sum()), "outcome": outcome(r, n, ru["minimums"]), "csi": dict(zip(("trial", "blend_equal_calls"), T.equal_csi(a, b, o, thr))),
          "own_cuts": {"blend": T.plain(b, o, T.SNOWY), "trial": T.plain(a, o, thr)}, "brier": float(np.mean((x.p - o) ** 2)),
          "by_day": {str(d): float(T.gains(a[m], b[m], o[m], np.ones((1, m.sum())), thr)[0]) for d in T.DAYS for m in [x.lead.to_numpy() == d]}}
    Path(out).write_text(json.dumps(r, indent=1) + "\n"); print(json.dumps(r, indent=1))


if __name__ == "__main__":
    f = {"fit": (fit, 4), "parity": (parity, 2), "error": (error, 2), "smoke": (smoke, 2), "score": (score, 4)}.get(sys.argv[1] if len(sys.argv) > 1 else "")
    if not f or len(sys.argv) != 2 + f[1]:
        raise SystemExit(__doc__)
    f[0](*sys.argv[2:])
