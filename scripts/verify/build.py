#!/usr/bin/env python3
"""Build the verification table: every archived forecast paired with what fell.

    python3 scripts/verify/build.py <archiveDir> <outDir> [--resorts src/data/resorts.json]

<archiveDir> holds the bucket's `archive/` tree (source=*/month=*/*.parquet).
Writes to <outDir>:
  pairs.parquet          one row per forecast × resort × tier × resort-local day × space
  scores.parquet/.csv    hit rates, errors and volume ratios by source, lead day, region
  station_pairs.csv      which SNOTEL / BC ASWS station stands in for each resort and tier
  eccc_pairs.parquet     Canadian resorts' public forecasts vs ECCC daily precipitation — a SEPARATE
                         truth, never mixed into pairs / station_pairs (eccc.py; scored by
                         scripts/model/canada_water.py)
  report.md              the readable summary (contains paid-source scores: PRIVATE)
  log.txt                public-safe counts only (printed to the Action log)

Rules (project instructions + claude/verification-table-plan.md):
- Missing is NULL, never zero. A forecast day counts only when the forecast's
  periods cover all of that resort-local day; a partial day is dropped.
- Precipitation ("liquid", mm) and snowfall ("snow", cm) are scored
  separately. Open-Meteo's snowfall is precip × 0.7, so its liquid score is
  the one that means something.
- Truth is SNOTEL (US) and BC ASWS snow pillows (BC + border Rockies):
  liquid = daily SWE gain, snow = daily depth gain. BC pillows are hourly;
  a day's reading is the median of the three hours around local midnight,
  so the gain over local day D is reading(D+1) − reading(D). Resort
  reports (OnTheSnow, "reported the following day") sit beside them as a
  flagged column and are never scored as truth. The Snow-Forecast hindcast is
  a forecast (its model at 0–6 h lead), never truth.
- Paid sources are tagged; nothing about them goes into log.txt, which the
  public Action log shows.
- Failures are loud: an impossible state raises instead of writing a table.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
from windows import window_truth  # noqa: E402
from eccc import eccc_truth  # noqa: E402
from fingerprint import fingerprint  # noqa: E402

PAID = ("snow-forecast", "snow-forecast-hindcast")
FORECAST_SOURCES = ("open-meteo-previous-runs", "open-meteo-ensemble", "snow-forecast",
                    "snow-forecast-hindcast", "nws", "onthesnow",
                    # 2026-11-11: regional European ensembles (archive/dictionary.yaml)
                    "dwd-icon-eps", "meteoswiss-icon-eps", "dynamical-ens", "nbm",
                    # 2026-11-18: HRRR precipitation, Canada's HRDPS, NOAA AIGEFS (extra_models.py).
                    # noaa-hrrr also holds upper-air instants; the variable filter keeps them out.
                    "noaa-hrrr", "msc-hrdps", "noaa-aigefs")
THRESHOLDS = {"liquid": (2.5, 10.0, 20.0), "snow": (2.5, 15.0, 30.0)}  # mm / cm per 24 h
STRICT_KM, STRICT_DELEV_M = 25.0, 300.0
# 2026-12-08 (Brian): Canadian truth (BC ASWS, ECCC) allows 350 m. Canada has far fewer stations, and the
# 300 m rule left only Cypress and Fernie (edge) with a strict BC pillow. SNOTEL stays at 300 m so US scores do not move.
STRICT_DELEV_CAN_M = 350.0
MAX_SWE_GAIN_MM, MAX_DEPTH_GAIN_CM = 150.0, 150.0  # above this a daily gain is a sensor fault
TRUTH_SOURCES = ("snotel", "bc-asws")  # station networks used as truth
# Temperature: every archived source that forecasts 2 m temperature. Daily
# high / low are scored against SNOTEL's daily TMAX / TMIN at the resort's
# strict station pair, after moving each forecast to the station's elevation
# at the standard lapse rate (the raw error is reported beside it).
TEMP_SOURCES = ("open-meteo-previous-runs", "open-meteo-ensemble", "snow-forecast",
                "snow-forecast-hindcast", "nws", "dwd-icon-eps", "meteoswiss-icon-eps", "dynamical-ens", "nbm",
                "noaa-hrrr", "msc-hrdps")
LAPSE_C_PER_M = 0.0065
TEMP_MIN_COVER_H = 20  # a forecast day needs ≥ this many hours covered to have a high and a low
THIN_EVENTS = 20  # fewer observed events than this → the score is flagged thin
DYN_HISTORY_BEFORE = "2026-10"
LIFT_FROM, LIFT_TO, LIFT_MIN_HOURS = 8, 16, 8  # lift hours, local; inclusive (matches scripts/temps/lib.js)  # dynamical-ens months before this are skipped (OOM, 2026-11-12)


def log(lines: list[str], msg: str) -> None:
    lines.append(msg)
    print(msg, file=sys.stderr)


# 2026-12-11: Verify died with DuckDB "failed to offload data block ... (67.6 GiB/67.6 GiB used)" (runs since 2026-12-01).
# The build keeps every intermediate table in an in-memory database, so anything over memory_limit goes to the temp
# directory, and the runner's disk is the real ceiling. Settings are now explicit (override by env), the biggest dead
# tables are dropped as soon as nothing reads them, and `stage()` prints working-set sizes so the next overrun names its
# stage. A run that exceeds the ceiling still fails; it now says where and how big, and never writes partial numbers.
MEMORY_LIMIT = os.environ.get("VERIFY_MEMORY_LIMIT", "12GB")
MAX_TEMP = os.environ.get("VERIFY_MAX_TEMP", "60GiB")
THREADS = int(os.environ.get("VERIFY_THREADS", "4"))
# Temperature is built one source at a time; a source with more than this many rows is split into resort buckets.
TEMP_CHUNK_ROWS = int(os.environ.get("VERIFY_TEMP_CHUNK_ROWS", "25000000"))
TEMP_MAX_BUCKETS = 32
_STAGE = ["start"]
_PEAK = {"mem": 0.0, "tmp": 0.0, "stop": None}


def _sample(con) -> tuple[float, float]:
    mem, tmp = con.execute("SELECT coalesce(sum(memory_usage_bytes), 0), coalesce(sum(temporary_storage_bytes), 0) "
                           "FROM duckdb_memory()").fetchone()
    return mem / 2**30, tmp / 2**30


def start_peak_sampler(con, every: float = 3.0) -> None:
    """Sample memory / spill every few seconds on its own cursor, so a stage line can say how high it PEAKED (the figure
    at the end of a stage is after its temporary tables are gone). Diagnostics only: any failure here is swallowed."""
    import threading
    stop = threading.Event()
    _PEAK["stop"] = stop
    cur = con.cursor()

    def run():
        while not stop.wait(every):
            try:
                m, t = _sample(cur)
                _PEAK["mem"], _PEAK["tmp"] = max(_PEAK["mem"], m), max(_PEAK["tmp"], t)
            except Exception:
                pass
    threading.Thread(target=run, daemon=True).start()


def stop_peak_sampler() -> None:
    if _PEAK["stop"] is not None:
        _PEAK["stop"].set()


def stage(con, label: str) -> None:
    """Remember the current build stage and print memory / spill sizes (counts of bytes only: public-safe).
    `peak` is the highest value sampled since the previous stage line."""
    _STAGE[0] = label
    try:
        mem, tmp = _sample(con)
        pm, pt = max(_PEAK["mem"], mem), max(_PEAK["tmp"], tmp)
        _PEAK["mem"] = _PEAK["tmp"] = 0.0
        print(f"[stage] {label}: memory {mem:.1f} GiB, spilled to temp {tmp:.1f} GiB "
              f"(peak since last stage: memory {pm:.1f}, spill {pt:.1f})", file=sys.stderr)
    except Exception as e:  # diagnostics must never fail the build
        print(f"[stage] {label}: (memory stats unavailable: {e})", file=sys.stderr)


def interior_holes(con, paid: tuple[str, ...]) -> list[tuple[str, str, int]]:
    """Partial forecast days with a fully covered day on BOTH sides in the same series (source, resort, model, issue).
    The first and last day of an issue are partial all the time; a hole in the middle means data went missing
    (2026-11-26: every Saturday's 18:00 UTC block was dropped by the live collector and nothing said so).
    Returns (source label, local_date, resorts). Paid source names are hidden: this feeds the public log."""
    rows = con.execute(f"""
      SELECT CASE WHEN source IN {paid} THEN 'a paid source' ELSE source END AS src, CAST(local_date AS VARCHAR), count(DISTINCT resort_id)
      FROM (SELECT source, resort_id, local_date, partial,
                   lag(local_date) OVER w AS pd, lead(local_date) OVER w AS nd, lag(partial) OVER w AS pp, lead(partial) OVER w AS np
            FROM (SELECT source, resort_id, tier, model, member, space, issue_key, local_date, cov_h < day_h - 0.01 AS partial FROM fday)
            WINDOW w AS (PARTITION BY source, resort_id, tier, model, member, space, issue_key ORDER BY local_date))
      WHERE partial AND pd = local_date - 1 AND nd = local_date + 1 AND NOT pp AND NOT np
      GROUP BY 1, 2 ORDER BY 1, 2""").fetchall()
    return [(a, b, int(c)) for a, b, c in rows]


def _archive_files(archive: Path, public_log: list[str]) -> list[str]:
    files = sorted(str(p) for p in archive.rglob("*.parquet"))
    if not files:
        raise SystemExit(f"no parquet files under {archive}")
    # 2026-11-12: the past-winter dynamical-ens load (51 + 31 members × 2 winters)
    # ran this build out of disk (verify 43210527079, OOM in f0). Until members are
    # aggregated before the dedupe (owner: verification session), those months are
    # left out — loudly, with a count — and only this season's dynamical-ens is scored.
    skip = [f for f in files if "/source=dynamical-ens/month=" in f
            and f.split("/source=dynamical-ens/month=")[1][:7] < DYN_HISTORY_BEFORE]
    if skip:
        files = [f for f in files if f not in set(skip)]
        log(public_log, f"SKIPPED {len(skip)} dynamical-ens history files (months before {DYN_HISTORY_BEFORE}): "
                        "member aggregation needed before they fit (see claude/state-2026-11-12-digest.md)")

    # ERA5 (2026-11-22) is a reanalysis for storm typing, neither forecast nor truth; it is read
    # directly by scripts/model/slr.py, never paired here (49 M rows would only cost memory).
    n_era5 = sum("/source=era5/" in f for f in files)
    files = [f for f in files if "/source=era5/" not in f]
    if n_era5:
        log(public_log, f"left out {n_era5} era5 files (reanalysis; read by slr.py, not paired)")
    return files


def _connect():
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    tmp_dir = tempfile.mkdtemp(prefix="verify-duckdb-")  # outside out/, which is uploaded wholesale
    con.execute(f"SET temp_directory = '{tmp_dir}'")
    con.execute(f"SET memory_limit = '{MEMORY_LIMIT}'")
    con.execute(f"SET max_temp_directory_size = '{MAX_TEMP}'")
    con.execute(f"SET threads = {THREADS}")
    try:
        start_peak_sampler(con)
    except Exception:
        pass
    return con, tmp_dir


def _state_dir(out: Path) -> Path:
    """Hand-off folder between the snow build and the temperature build (NOT inside out/, which is uploaded)."""
    return out.resolve().parent / (out.resolve().name + ".state")


def build(archive: Path, out: Path, resorts_path: Path) -> dict:
    """The snow / water build: pairs, scores, window truth, ECCC. Temperature is built apart (build_temperature)."""
    out.mkdir(parents=True, exist_ok=True)
    public_log: list[str] = []
    files = _archive_files(archive, public_log)
    con, tmp_dir = _connect()
    try:
        return _build(con, files, public_log, out, resorts_path)
    finally:
        stop_peak_sampler()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _file_list(files: list[str]) -> str:
    return "[" + ", ".join("'" + f.replace("'", "''") + "'" for f in files) + "]"


def _fsrc_select(raw: str) -> str:
    """The forecast source view: Snow-Forecast's old "night" periods end at 06:00 local (see below). `raw` is a relation."""
    return f"""
    SELECT r.* REPLACE (
      CASE WHEN r.source IN ('snow-forecast', 'snow-forecast-hindcast') AND r.period_label = 'night'
           THEN timezone(z.tz, CAST(CAST(timezone(z.tz, r.valid_start) AS DATE) + 1 AS TIMESTAMP) + INTERVAL 6 HOUR)
           ELSE r.valid_end END AS valid_end)
    FROM {raw} r LEFT JOIN resorts z USING (resort_id)"""


def _base_views(con, files: list[str], resorts_path: Path) -> dict:
    """raw (every archive row), resorts, and fsrc (raw with Snow-Forecast's night fixed). Returns the resorts.json content."""
    con.execute(f"CREATE VIEW raw AS SELECT * FROM read_parquet({_file_list(files)}, union_by_name = true, hive_partitioning = false)")
    meta = json.loads(resorts_path.read_text())
    resorts = [(r["id"], r["region"], r["tz"], len(r.get("slugs", [])) > 1) for r in meta["resorts"]]
    con.execute("CREATE TABLE resorts(resort_id VARCHAR, region VARCHAR, tz VARCHAR, multi_slug BOOLEAN)")
    con.executemany("INSERT INTO resorts VALUES (?, ?, ?, ?)", resorts)
    # ---------------------------------------------------------------- forecasts
    # Archived Snow-Forecast rows before parser sf-archive-3 / sf-hindcast-2 end
    # "night" 12 real hours after 18:00, which overlaps (spring) or leaves a gap
    # (autumn) across DST. Snow-Forecast's night is 18:00 → 06:00 local.
    con.execute("CREATE VIEW fsrc AS" + _fsrc_select("raw"))
    return meta


def _build(con, files: list[str], public_log: list[str], out: Path, resorts_path: Path) -> dict:
    meta = _base_views(con, files, resorts_path)
    combine_max = meta.get("combine", {}).get("rule") == "max"

    # nbm-1/2 read NBM's reversed odd grid rows backwards: wrong values for ~half the resorts.
    has_pv = "parser_version" in [c[0] for c in con.execute("DESCRIBE raw").fetchall()]
    nbm_filter = ("AND NOT (source = 'nbm' AND coalesce(parser_version, '') IN ('nbm-1', 'nbm-2'))"
                  if has_pv else "")
    # NBM 06z/18z are archived from 2026-11-23 (plan-near-term-models step 3). Until we have scored them as their own cycles,
    # scoring keeps only 00z/12z so existing NBM scores do not move. NBM_ALL_CYCLES=1 scores every cycle.
    if os.environ.get("NBM_ALL_CYCLES") != "1":
        nbm_filter += " AND NOT (source = 'nbm' AND issued_at IS NOT NULL AND hour(issued_at) IN (6, 18))"
    con.execute(f"""
    CREATE TABLE f0 AS
    SELECT source, kind, resort_id, coalesce(tier, 'mid') AS tier, coalesce(station_id, '') AS station_id,
           coalesce(model, '') AS model, coalesce(member, -1) AS member,
           CASE WHEN variable = 'snow' THEN 'snow' ELSE 'liquid' END AS space,
           CASE WHEN source = 'open-meteo-previous-runs' THEN period_label
                ELSE strftime(coalesce(issued_at, fetched_at), '%Y-%m-%dT%H:%M:%SZ') END AS issue_key,
           CASE WHEN source = 'open-meteo-previous-runs' THEN NULL ELSE coalesce(issued_at, fetched_at) END AS issue_ts,
           valid_start, valid_end, value, fetched_at
    FROM fsrc
    WHERE kind IN ('forecast', 'hindcast') AND source IN {FORECAST_SOURCES}
      AND variable IN ('snow', 'precip') AND value IS NOT NULL AND resort_id IS NOT NULL
      AND valid_end > valid_start
      {nbm_filter}
    QUALIFY row_number() OVER (
      PARTITION BY source, resort_id, tier, station_id, model, member, issue_key, valid_start, valid_end, variable
      ORDER BY fetched_at DESC) = 1
    """)
    if con.execute("SELECT count(*) FROM f0").fetchone()[0] == 0:
        raise SystemExit("no forecast rows in the archive")
    unknown = con.execute("SELECT DISTINCT resort_id FROM f0 ANTI JOIN resorts USING (resort_id)").fetchall()
    if unknown:
        raise SystemExit(f"forecast rows for resorts not in resorts.json: {[u[0] for u in unknown]}")

    # Several slugs (Palisades) are faces of one mountain: snow takes the max.
    bad = con.execute("""
      SELECT DISTINCT source || '/' || resort_id FROM f0 JOIN resorts USING (resort_id)
      GROUP BY source, resort_id, multi_slug HAVING count(DISTINCT station_id) > 1 AND NOT multi_slug""").fetchall()
    if bad:
        raise SystemExit(f"several station_ids for single-slug resorts: {[b[0] for b in bad]}")
    agg = "max" if combine_max else "sum"
    con.execute(f"""
    CREATE TABLE f1 AS
    SELECT source, kind, resort_id, tier, model, member, space, issue_key, min(issue_ts) AS issue_ts,
           valid_start, valid_end, {agg}(value) AS value
    FROM f0 GROUP BY ALL""")
    con.execute("DROP TABLE f0")   # f1 is the deduped, combined copy; nothing reads f0 again
    stage(con, "f1 built")

    # Split every period across the resort-local days it overlaps, pro rata.
    con.execute("""
    CREATE TABLE fday AS
    WITH x AS (
      SELECT f.*, r.tz, r.region,
             CAST(timezone(r.tz, f.valid_start) AS DATE) AS d0,
             CAST(timezone(r.tz, f.valid_end - INTERVAL 1 SECOND) AS DATE) AS d1
      FROM f1 f JOIN resorts r USING (resort_id)
    ), y AS (
      SELECT x.*, CAST(unnest(generate_series(CAST(d0 AS TIMESTAMP), CAST(d1 AS TIMESTAMP), INTERVAL 1 DAY)) AS DATE) AS local_date
      FROM x
    ), z AS (
      SELECT y.*, timezone(tz, CAST(local_date AS TIMESTAMP)) AS day_start,
             timezone(tz, CAST(local_date AS TIMESTAMP) + INTERVAL 1 DAY) AS day_end
      FROM y
    )
    SELECT source, kind, resort_id, region, tz, tier, model, member, space, issue_key,
           min(issue_ts) AS issue_ts, local_date, any_value(day_start) AS day_start,
           sum(value * epoch(least(valid_end, day_end) - greatest(valid_start, day_start))
                     / epoch(valid_end - valid_start)) AS fc_amount,
           sum(epoch(least(valid_end, day_end) - greatest(valid_start, day_start))) / 3600 AS cov_h,
           any_value(epoch(day_end - day_start) / 3600) AS day_h
    FROM z GROUP BY source, kind, resort_id, region, tz, tier, model, member, space, issue_key, local_date
    """)
    over = con.execute("SELECT count(*) FROM fday WHERE cov_h > day_h + 0.01").fetchone()[0]
    if over:
        # Details (may name paid sources) go to the sealed report; the public log gets counts only.
        con.execute(f"""COPY (
          SELECT d.source, d.resort_id, d.tier, d.model, d.member, d.space, d.issue_key, d.local_date, d.cov_h, d.day_h,
                 (SELECT string_agg(strftime(f.valid_start, '%m-%d %H:%M') || '→' || strftime(f.valid_end, '%m-%d %H:%M')
                                    || '=' || CAST(f.value AS VARCHAR), '; ' ORDER BY f.valid_start)
                  FROM f1 f WHERE f.source = d.source AND f.resort_id = d.resort_id AND f.tier = d.tier
                    AND f.model = d.model AND f.member = d.member AND f.space = d.space AND f.issue_key = d.issue_key
                    AND f.valid_end > d.day_start AND f.valid_start < d.day_start + INTERVAL 1 DAY) AS periods
          FROM fday d WHERE d.cov_h > d.day_h + 0.01 ORDER BY d.source, d.resort_id, d.local_date LIMIT 300
        ) TO '{out / 'diagnostics.csv'}' (HEADER)""")
        by = con.execute(f"""SELECT CASE WHEN source IN {PAID} THEN 'a paid source' ELSE source END, count(*)
                             FROM fday WHERE cov_h > day_h + 0.01 GROUP BY 1 ORDER BY 1""").fetchall()
        msg = f"{over} forecast days are covered more than once (overlapping periods within one issue): " + \
              ", ".join(f"{s} {n}" for s, n in by) + ". Details in the sealed report's diagnostics.csv."
        (out / "log.txt").write_text(msg + "\n")
        raise SystemExit(msg)
    holes = interior_holes(con, PAID)
    if holes:
        shown = "; ".join(f"{src} {d} ({n} resorts)" for src, d, n in holes[:12]) + (" …" if len(holes) > 12 else "")
        msg = (f"WARNING {len(holes)} forecast days have a hole inside an otherwise complete run (a partial day with full days "
               f"either side). They are dropped, not scored as zero, but data is missing: {shown}")
        log(public_log, msg)
        print(f"::warning title=verify: forecast days with holes::{msg}")  # shows as an annotation on the Action run
    con.execute("DELETE FROM fday WHERE cov_h < day_h - 0.01")  # partial day: not zero, just not scorable

    con.execute("""
    CREATE TABLE fc AS
    SELECT *,
      CASE WHEN source = 'open-meteo-previous-runs' THEN CAST(regexp_extract(issue_key, '(\\d+)$', 1) AS INTEGER)
           WHEN kind = 'hindcast' THEN 0
           ELSE datediff('day', CAST(timezone(tz, issue_ts) AS DATE), local_date) END AS lead_day,
      -- previous_dayN: hour V comes from the newest run issued >= 24N h before V (init = floor6(V - 24N h); proven for gfs_seamless and
      -- gem_seamless 2026-11-24, scripts/diag/om_prev_timing.py; ECMWF assumed). Mean run age at the start of a local day, after
      -- verify's pro-rata 6-h block split, is 24(N-1) + 14 = 24N - 10 h (DST-free mid-winter, Mountain/Pacific). Day 0 is the current run: 0.
      -- A label only: nothing here filters on it or scores by it, so no score moves.
      CASE WHEN source = 'open-meteo-previous-runs' THEN
             CASE WHEN CAST(regexp_extract(issue_key, '(\\d+)$', 1) AS INTEGER) = 0 THEN 0.0
                  ELSE 24.0 * CAST(regexp_extract(issue_key, '(\\d+)$', 1) AS INTEGER) - 10.0 END
           WHEN kind = 'hindcast' THEN 0.0
           ELSE epoch(day_start - issue_ts) / 3600 END AS lead_hours
    FROM fday""")
    con.execute("DELETE FROM fc WHERE lead_day < 0")
    con.execute("DROP TABLE fday")  # only interior_holes / the overlap check read it, both above
    stage(con, "fc built")

    # ---------------------------------------------------------------- forecast temperature
    # Snow-to-liquid ratio depends on the temperature WHILE it precipitates, so
    # each forecast day gets the 2 m temperature weighted by each 6 h block's
    # precipitation (plain mean when the day is dry). Open-Meteo sources only.
    con.execute("""
    CREATE TABLE ft AS
    WITH b AS (
      SELECT source, resort_id, coalesce(tier, 'mid') AS tier, coalesce(model, '') AS model,
             coalesce(member, -1) AS member,
             CASE WHEN source = 'open-meteo-previous-runs' THEN period_label
                  ELSE strftime(coalesce(issued_at, fetched_at), '%Y-%m-%dT%H:%M:%SZ') END AS issue_key,
             valid_start,
             avg(CASE WHEN variable IN ('temp_min', 'temp_max') THEN value END) AS t_mid,
             max(CASE WHEN variable = 'precip' THEN value END) AS p
      FROM raw
      WHERE source IN ('open-meteo-previous-runs', 'open-meteo-ensemble')
        AND variable IN ('temp_min', 'temp_max', 'precip') AND value IS NOT NULL
      GROUP BY ALL
    )
    SELECT b.source, b.resort_id, b.tier, b.model, b.member, b.issue_key,
           CAST(timezone(r.tz, b.valid_start + INTERVAL 3 HOUR) AS DATE) AS local_date,
           coalesce(sum(b.p * b.t_mid) / nullif(sum(CASE WHEN b.t_mid IS NOT NULL THEN b.p END), 0),
                    avg(b.t_mid)) AS fc_temp_c
    FROM b JOIN resorts r USING (resort_id)
    GROUP BY ALL""")

    # ---------------------------------------------------------------- truth: SNOTEL + BC ASWS
    con.execute(f"""
    CREATE TABLE cand AS
    SELECT resort_id, station_id, source AS truth_source, arg_max(value, fetched_at) AS km,
           arg_max(elevation_m, fetched_at) AS st_elev, arg_max(value_text, fetched_at) AS station_name
    FROM raw WHERE source IN {TRUTH_SOURCES} AND kind = 'mapping' GROUP BY resort_id, station_id, source""")
    con.execute("""
    CREATE TABLE tier_elev AS
    SELECT resort_id, tier, mode(elevation_m) AS tier_elev FROM raw
    WHERE source IN ('snow-forecast', 'snow-forecast-hindcast') AND kind IN ('forecast', 'hindcast')
      AND elevation_m IS NOT NULL AND tier IS NOT NULL GROUP BY ALL""")
    con.execute(f"""
    CREATE TABLE station_pairs AS
    WITH c AS (
      SELECT t.resort_id, t.tier, t.tier_elev, c.station_id, c.truth_source, c.station_name, c.km, c.st_elev,
             c.st_elev - t.tier_elev AS delev,
             c.km / {STRICT_KM} + abs(c.st_elev - t.tier_elev) / {STRICT_DELEV_M} AS score,
             c.km <= {STRICT_KM} AND abs(c.st_elev - t.tier_elev) <=
               CASE WHEN c.truth_source = 'bc-asws' THEN {STRICT_DELEV_CAN_M} ELSE {STRICT_DELEV_M} END AS strict
      FROM tier_elev t JOIN cand c USING (resort_id)
    )
    SELECT resort_id, tier, tier_elev, station_id, truth_source, station_name, km, st_elev, delev,
           CASE WHEN strict THEN 'strict' ELSE 'loose' END AS pair_quality
    FROM c QUALIFY row_number() OVER (PARTITION BY resort_id, tier ORDER BY strict DESC, score) = 1""")

    con.execute("""
    CREATE TABLE sn AS
    SELECT station_id, variable, valid_start, value FROM raw
    WHERE source = 'snotel' AND kind = 'observation' AND period_label = 'daily'
      AND variable IN ('swe', 'snow_depth', 'precip_accum') AND value IS NOT NULL
    QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1""")

    # Is a daily SNOTEL value the reading at the START of its date or the END?
    # Test both against the newest model run's precipitation; the data decides.
    con.execute("""
    CREATE TABLE sn_day AS
    SELECT p.resort_id, p.tier, s.station_id, s.variable,
           CAST(timezone(r.tz, s.valid_start + INTERVAL 1 HOUR) AS DATE) AS obs_date, s.value
    FROM sn s JOIN station_pairs p USING (station_id) JOIN resorts r USING (resort_id)
    WHERE p.truth_source = 'snotel'""")
    con.execute("""
    CREATE TABLE sn_gain AS
    SELECT *,
      CASE WHEN datediff('day', obs_date, lead(obs_date) OVER w) = 1 THEN lead(value) OVER w - value END AS gain_start,
      CASE WHEN datediff('day', lag(obs_date) OVER w, obs_date) = 1 THEN value - lag(value) OVER w END AS gain_end
    FROM sn_day WINDOW w AS (PARTITION BY resort_id, tier, station_id, variable ORDER BY obs_date)""")
    corr = con.execute("""
      SELECT corr(f.fc_amount, g.gain_start), corr(f.fc_amount, g.gain_end), count(*)
      FROM fc f JOIN sn_gain g ON g.resort_id = f.resort_id AND g.tier = f.tier AND g.obs_date = f.local_date
      WHERE f.source = 'open-meteo-previous-runs' AND f.issue_key = 'previous_day0' AND f.space = 'liquid'
        AND g.variable = 'swe'""").fetchone()
    c_start, c_end, n_corr = corr
    if not n_corr:
        raise SystemExit("no overlap between model precipitation and SNOTEL SWE — cannot pair truth")
    align = "start" if (c_start or -1) >= (c_end or -1) else "end"
    log(public_log, f"SNOTEL day alignment: start-of-day r={c_start:.3f}, end-of-day r={c_end:.3f} "
                    f"(n={n_corr}) → using {align}-of-day readings")

    # BC ASWS pillows report hourly in UTC. A day's reading is the median of
    # the readings at 23:00, 00:00 and 01:00 local around its midnight (two of
    # three needed; one hour alone is too noisy on a pillow), so the gain over
    # local day D is reading(D+1) − reading(D): start-of-day by construction.
    con.execute("""
    CREATE TABLE bc_day AS
    WITH h AS (
      SELECT station_id, variable, valid_start, value FROM raw
      WHERE source = 'bc-asws' AND kind = 'observation' AND period_label = 'hourly'
        AND variable IN ('swe', 'snow_depth', 'precip_accum') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1
    ), p AS (
      SELECT DISTINCT p.resort_id, p.tier, p.station_id, r.tz
      FROM station_pairs p JOIN resorts r USING (resort_id) WHERE p.truth_source = 'bc-asws'
    ), x AS (
      SELECT p.resort_id, p.tier, h.station_id, h.variable, h.value,
             timezone(p.tz, h.valid_start) AS local_ts,
             CAST(timezone(p.tz, h.valid_start + INTERVAL 90 MINUTE) AS DATE) AS obs_date
      FROM h JOIN p USING (station_id)
    )
    SELECT resort_id, tier, station_id, variable, obs_date, median(value) AS value
    FROM x WHERE hour(local_ts) IN (23, 0, 1)
    GROUP BY ALL HAVING count(*) >= 2""")
    con.execute("""
    CREATE TABLE bc_gain AS
    SELECT *,
      CASE WHEN datediff('day', obs_date, lead(obs_date) OVER w) = 1 THEN lead(value) OVER w - value END AS gain
    FROM bc_day WINDOW w AS (PARTITION BY resort_id, tier, station_id, variable ORDER BY obs_date)""")

    con.execute(f"""
    CREATE TABLE truth AS
    SELECT resort_id, tier, obs_date AS local_date, any_value(station_id) AS station_id, 'snotel' AS truth_source,
      max(CASE WHEN variable = 'swe' THEN gain_{align} END) AS d_swe,
      max(CASE WHEN variable = 'snow_depth' THEN gain_{align} END) AS d_depth,
      max(CASE WHEN variable = 'precip_accum' THEN gain_{align} END) AS d_precip
    FROM sn_gain GROUP BY resort_id, tier, obs_date
    UNION ALL
    SELECT resort_id, tier, obs_date, any_value(station_id), 'bc-asws',
      max(CASE WHEN variable = 'swe' THEN gain END),
      max(CASE WHEN variable = 'snow_depth' THEN gain END),
      max(CASE WHEN variable = 'precip_accum' THEN gain END)
    FROM bc_gain GROUP BY resort_id, tier, obs_date""")
    dup = con.execute("SELECT count(*) FROM (SELECT 1 FROM truth GROUP BY resort_id, tier, local_date HAVING count(*) > 1)").fetchone()[0]
    if dup:
        raise SystemExit(f"{dup} resort-tier-days have truth from two sources — station_pairs should give one")
    bc = con.execute("""
      SELECT corr(f.fc_amount, t.d_swe), count(*) FROM fc f
      JOIN truth t ON t.resort_id = f.resort_id AND t.tier = f.tier AND t.local_date = f.local_date
      WHERE t.truth_source = 'bc-asws' AND f.source = 'open-meteo-previous-runs' AND f.issue_key = 'previous_day0'
        AND f.space = 'liquid' AND t.d_swe BETWEEN 0 AND 150""").fetchone()
    if bc[1]:
        log(public_log, f"BC ASWS check: model precip vs pillow SWE gain r={bc[0]:.3f} (n={bc[1]})")
    else:
        log(public_log, "BC ASWS: no paired days yet (needs the bc-asws backfill or live runs)")
    con.execute(f"""
    CREATE TABLE truth2 AS
    SELECT resort_id, tier, local_date, station_id, truth_source,
      CASE WHEN d_swe IS NULL OR d_swe > {MAX_SWE_GAIN_MM} THEN NULL ELSE greatest(d_swe, 0) END AS obs_swe_gain_mm,
      CASE WHEN d_depth IS NULL OR d_depth > {MAX_DEPTH_GAIN_CM} THEN NULL ELSE greatest(d_depth, 0) END AS obs_depth_gain_cm,
      CASE WHEN d_precip IS NULL OR d_precip < 0 OR d_precip > {MAX_SWE_GAIN_MM} THEN NULL ELSE d_precip END AS obs_precip_gain_mm,
      (d_swe > {MAX_SWE_GAIN_MM} OR d_depth > {MAX_DEPTH_GAIN_CM}) AS sensor_flag
    FROM truth""")
    # Daily liquid truth at strict mid-tier pairs, on its own (2026-11-21): longrange.py scores
    # ensembles out to 15 days straight from the archive (past-winter dynamical-ens included)
    # and needs truth for days no row in `pairs` happens to cover.
    con.execute(f"""COPY (
      SELECT t.resort_id, r.region, r.tz, t.local_date, t.truth_source, t.obs_swe_gain_mm AS obs,
             CASE WHEN month(t.local_date) >= 7 THEN year(t.local_date) ELSE year(t.local_date) - 1 END AS winter
      FROM truth2 t JOIN station_pairs p ON p.resort_id = t.resort_id AND p.tier = t.tier
      JOIN resorts r ON r.resort_id = t.resort_id
      WHERE t.tier = 'mid' AND p.pair_quality = 'strict' AND t.obs_swe_gain_mm IS NOT NULL
    ) TO '{out / 'truth_daily.parquet'}' (FORMAT parquet)""")

    # SNOTEL peak depth gain (2026-11-17): the day's highest hourly depth (3-hour running median,
    # sensor noise is ±1–2 cm) minus the depth at local midnight. New snow settles within hours, so
    # the midnight-to-midnight change undercounts it; the peak catches most of what fell. Needs hourly
    # depth (live collector; past winters from the snotel-hourly-snow backfill) and ≥ 20 readings
    # that day. Missing is NULL. A second snow truth beside obs_depth_gain_cm, not a replacement.
    con.execute(f"""
    CREATE TABLE sn_peak AS
    WITH h AS (
      SELECT station_id, valid_start, value FROM raw
      WHERE source = 'snotel' AND kind = 'observation' AND period_label = 'hourly'
        AND variable = 'snow_depth' AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY station_id, valid_start ORDER BY fetched_at DESC) = 1
    ), s AS (
      SELECT p.resort_id, p.tier, h.station_id, timezone(r.tz, h.valid_start) AS lt,
             median(h.value) OVER (PARTITION BY p.resort_id, p.tier, h.station_id ORDER BY h.valid_start
                                   ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS v
      FROM h JOIN station_pairs p USING (station_id) JOIN resorts r USING (resort_id)
      WHERE p.truth_source = 'snotel'
    )
    SELECT resort_id, tier, CAST(lt AS DATE) AS local_date,
           CASE WHEN max(v) - arg_min(v, lt) > {MAX_DEPTH_GAIN_CM} THEN NULL
                ELSE greatest(max(v) - arg_min(v, lt), 0) END AS obs_depth_peak_gain_cm
    FROM s GROUP BY resort_id, tier, CAST(lt AS DATE)
    HAVING count(*) >= 20 AND hour(min(lt)) = 0""")
    n_peak = con.execute("SELECT count(*) FROM sn_peak").fetchone()[0]
    log(public_log, f"SNOTEL peak depth gain: {n_peak} resort-tier-days with ≥ 20 hourly readings")

    # ---------------------------------------------------------------- resort reports (flagged)
    con.execute("""
    CREATE TABLE ots AS
    WITH o AS (
      SELECT r.resort_id, CAST(timezone(r.tz, o.valid_start) AS DATE) AS local_date, o.value, o.fetched_at,
             CAST(timezone(r.tz, o.fetched_at) AS DATE) AS fdate
      FROM raw o JOIN resorts r USING (resort_id)
      WHERE o.source = 'onthesnow' AND o.variable = 'reported_daily_snow' AND o.value IS NOT NULL
    )
    SELECT resort_id, local_date, value AS ots_reported_cm, fdate = local_date + 1 AS ots_next_day
    FROM o WHERE fdate > local_date
    QUALIFY row_number() OVER (PARTITION BY resort_id, local_date
      ORDER BY (fdate = local_date + 1) DESC,
               CASE WHEN fdate = local_date + 1 THEN -epoch(fetched_at) ELSE epoch(fetched_at) END) = 1""")

    # ---------------------------------------------------------------- the table
    paid_list = ", ".join(f"'{p}'" for p in PAID)
    con.execute(f"""
    CREATE TABLE pairs AS
    SELECT f.source, f.kind, f.source IN ({paid_list}) AS paid,
           f.source || CASE WHEN f.model <> '' THEN ':' || f.model ELSE '' END AS source_label,
           f.resort_id, f.region, f.tier, f.model, f.member, f.space, f.issue_key, f.issue_ts,
           f.lead_day, f.lead_hours, f.local_date, f.fc_amount, ft.fc_temp_c,
           p.station_id, p.truth_source, p.pair_quality, p.km AS station_km, p.delev AS station_delev_m,
           t.obs_swe_gain_mm, t.obs_depth_gain_cm, pk.obs_depth_peak_gain_cm, t.obs_precip_gain_mm, t.sensor_flag,
           CASE WHEN t.obs_swe_gain_mm >= 5 THEN t.obs_depth_gain_cm * 10 / t.obs_swe_gain_mm END AS obs_slr,
           CASE f.space WHEN 'liquid' THEN t.obs_swe_gain_mm ELSE t.obs_depth_gain_cm END AS obs,
           o.ots_reported_cm, o.ots_next_day,
           CASE WHEN month(f.local_date) >= 7 THEN year(f.local_date) ELSE year(f.local_date) - 1 END AS winter
    FROM fc f
    LEFT JOIN ft ON ft.source = f.source AND ft.resort_id = f.resort_id AND ft.tier = f.tier
      AND ft.model = f.model AND ft.member = f.member AND ft.issue_key = f.issue_key AND ft.local_date = f.local_date
    LEFT JOIN station_pairs p ON p.resort_id = f.resort_id AND p.tier = f.tier
    LEFT JOIN truth2 t ON t.resort_id = f.resort_id AND t.tier = f.tier AND t.local_date = f.local_date
    LEFT JOIN sn_peak pk ON pk.resort_id = f.resort_id AND pk.tier = f.tier AND pk.local_date = f.local_date
    LEFT JOIN ots o ON o.resort_id = f.resort_id AND o.local_date = f.local_date""")
    con.execute("""
    ALTER TABLE pairs ADD COLUMN split VARCHAR;
    UPDATE pairs SET split = CASE WHEN winter = 2024 THEN 'train' WHEN winter = 2025 THEN 'test' WHEN winter < 2024 THEN 'hist' ELSE 'live' END""")
    con.execute(f"COPY pairs TO '{out / 'pairs.parquet'}' (FORMAT parquet, COMPRESSION zstd)")
    con.execute("DROP TABLE ft")  # the per-day temperature join is done
    stage(con, "pairs written")

    # ECCC daily precipitation (2026-11-23): its own truth path and its own eccc_pairs.parquet,
    # never mixed into station_pairs / pairs, so the SNOTEL / BC ASWS scores do not move (eccc.py).
    estats = eccc_truth(con, out, lambda m: log(public_log, m), STRICT_KM, STRICT_DELEV_CAN_M)

    # CoCoRaHS / SNODAS / AMeDAS / SLF: scored on their own 24 h windows (windows.py).
    stage(con, "window truth start")
    wstats = window_truth(con, out, lambda m: log(public_log, m), THRESHOLDS, paid_list, THIN_EVENTS)
    con.execute("DROP TABLE f1")  # last reader was the window pairing
    stage(con, "window truth done")

    # ---------------------------------------------------------------- scores
    con.execute("CREATE TABLE thr(space VARCHAR, t DOUBLE)")
    con.executemany("INSERT INTO thr VALUES (?, ?)", [(s, t) for s, ts in THRESHOLDS.items() for t in ts])
    con.execute("""
    CREATE TABLE det AS
    SELECT source_label, paid, space, split, region, resort_id, lead_day, local_date, issue_key,
           avg(fc_amount) AS fc, list(fc_amount) AS members, count(*) AS n_members, any_value(obs) AS obs
    FROM pairs WHERE obs IS NOT NULL AND pair_quality = 'strict' AND tier = 'mid'
    GROUP BY source_label, paid, space, split, region, resort_id, lead_day, local_date, issue_key""")
    con.execute(f"""
    CREATE TABLE scores AS
    WITH s AS (
      SELECT d.*, thr.t,
             d.fc >= thr.t AS f, d.obs >= thr.t AS o,
             CASE WHEN d.n_members > 1 THEN len(list_filter(d.members, lambda x: x >= thr.t)) / d.n_members END AS prob
      FROM det d JOIN thr USING (space)
    )
    SELECT source_label, any_value(paid) AS paid, space, split, coalesce(region, 'ALL') AS region, lead_day, t AS threshold,
           count(*) AS n, count(DISTINCT resort_id) AS resorts,
           sum(CAST(o AS INT)) AS events,
           sum(CAST(f AND o AS INT)) AS hits, sum(CAST(NOT f AND o AS INT)) AS misses,
           sum(CAST(f AND NOT o AS INT)) AS false_alarms, sum(CAST(NOT f AND NOT o AS INT)) AS correct_negatives,
           hits / nullif(hits + misses, 0) AS pod,
           false_alarms / nullif(hits + false_alarms, 0) AS far,
           hits / nullif(hits + misses + false_alarms, 0) AS csi,
           (hits + false_alarms) / nullif(hits + misses, 0) AS freq_bias,
           avg(power(prob - CAST(o AS INT), 2)) AS brier,
           avg(abs(fc - obs)) AS mae, avg(fc - obs) AS mean_error,
           sum(fc) / nullif(sum(obs), 0) AS volume_ratio,
           sum(CAST(o AS INT)) < {THIN_EVENTS} AS thin
    FROM s
    GROUP BY GROUPING SETS ((source_label, space, split, region, lead_day, t), (source_label, space, split, lead_day, t))""")
    con.execute(f"COPY (SELECT * FROM scores ORDER BY ALL) TO '{out / 'scores.parquet'}' (FORMAT parquet)")
    con.execute(f"COPY (SELECT * FROM scores ORDER BY ALL) TO '{out / 'scores.csv'}' (HEADER)")
    con.execute(f"COPY (SELECT * FROM station_pairs ORDER BY resort_id, tier) TO '{out / 'station_pairs.csv'}' (HEADER)")

    # Temperature is NOT built here (2026-12-18): it runs as its own later process (build_temperature) so an overrun there
    # can never discard the snow tables above. Hand it the station pairs it needs, typed exactly as they are here.
    state = _state_dir(out)
    state.mkdir(parents=True, exist_ok=True)
    con.execute(f"COPY station_pairs TO '{state / 'station_pairs.parquet'}' (FORMAT parquet)")

    # ---------------------------------------------------------------- checks + logs
    stats = dict(wstats)
    stats.update({k: v for k, v in estats.items() if k != 'eccc_dropped_by_flag'})
    for name, q in {
        "forecast_days": "SELECT count(*) FROM fc",
        "pairs_with_truth": "SELECT count(*) FROM pairs WHERE obs IS NOT NULL",
        "resorts_with_strict_pair": "SELECT count(DISTINCT resort_id) FROM station_pairs WHERE pair_quality = 'strict' AND tier = 'mid'",
        "resorts_with_strict_pair_bc": "SELECT count(DISTINCT resort_id) FROM station_pairs WHERE pair_quality = 'strict' AND tier = 'mid' AND truth_source = 'bc-asws'",
        "pairs_with_bc_truth": "SELECT count(*) FROM pairs WHERE obs IS NOT NULL AND truth_source = 'bc-asws'",
        "resorts_with_any_pair": "SELECT count(DISTINCT resort_id) FROM station_pairs WHERE tier = 'mid'",
        "resorts_total": "SELECT count(*) FROM resorts",
        "sensor_flags": "SELECT count(*) FROM truth2 WHERE sensor_flag",
        "ots_days": "SELECT count(*) FROM ots",
    }.items():
        stats[name] = con.execute(q).fetchone()[0]
    if stats["pairs_with_truth"] == 0:
        raise SystemExit("no forecast day found its truth — check station pairs and day alignment")
    stats["alignment"] = {"used": align, "r_start": c_start, "r_end": c_end, "n": n_corr}
    for k, v in stats.items():
        if k != "alignment":
            log(public_log, f"{k}: {v}")
    for src, n in con.execute(f"""SELECT source, count(*) FROM fc WHERE source NOT IN ({paid_list})
                                  GROUP BY source ORDER BY source""").fetchall():
        log(public_log, f"  {src}: {n} forecast days")
    (out / "log.txt").write_text("\n".join(public_log) + "\n")
    (out / "report.md").write_text(report(con, stats))
    # Proof that a rebuild did not move any score over the days an older build also covers (sealed with the report).
    (out / "overlap_fingerprint.json").write_text(json.dumps(fingerprint(out), indent=1, sort_keys=True) + "\n")
    return stats


TDAY_SQL = """
    WITH x AS (
      SELECT b.*, r.tz, r.region,
             CAST(timezone(r.tz, b.valid_start) AS DATE) AS d0,
             CAST(timezone(r.tz, b.valid_end - INTERVAL 1 SECOND) AS DATE) AS d1
      FROM tb b JOIN resorts r USING (resort_id)
    ), y AS (
      SELECT x.*, CAST(unnest(generate_series(CAST(d0 AS TIMESTAMP), CAST(d1 AS TIMESTAMP), INTERVAL 1 DAY)) AS DATE) AS local_date
      FROM x
    ), z AS (
      SELECT y.*, timezone(tz, CAST(local_date AS TIMESTAMP)) AS day_start,
             timezone(tz, CAST(local_date AS TIMESTAMP) + INTERVAL 1 DAY) AS day_end
      FROM y
    ), m AS (
      SELECT source, kind, resort_id, region, tz, tier, model, member, issue_key, min(issue_ts) AS issue_ts, local_date,
             any_value(day_start) AS day_start, max(hi) AS hi, min(lo) AS lo, avg(elev) AS elev,
             sum(epoch(least(valid_end, day_end) - greatest(valid_start, day_start))) / 3600 AS cov_h,
             -- lift-hours low (the −10 °F veto): coldest HOURLY value 08:00–16:00 local, ≥ 8 of the 9 hours
             CASE WHEN count(*) FILTER (WHERE valid_end - valid_start = INTERVAL 1 HOUR
                                          AND hour(timezone(tz, valid_start)) BETWEEN {LIFT_FROM} AND {LIFT_TO}) >= {LIFT_MIN_HOURS}
                  THEN min(lo) FILTER (WHERE valid_end - valid_start = INTERVAL 1 HOUR
                                         AND hour(timezone(tz, valid_start)) BETWEEN {LIFT_FROM} AND {LIFT_TO}) END AS lift
      FROM z GROUP BY source, kind, resort_id, region, tz, tier, model, member, issue_key, local_date
    )
    SELECT source, kind, resort_id, region, tz, tier, model, issue_key, min(issue_ts) AS issue_ts, local_date,
           any_value(day_start) AS day_start, median(hi) AS hi, median(lo) AS lo, median(lift) AS lift, avg(elev) AS elev,
           count(*) AS n_members
    FROM m WHERE cov_h >= {TEMP_MIN_COVER_H}
    GROUP BY source, kind, resort_id, region, tz, tier, model, issue_key, local_date
"""


def _source_of(path: str) -> str | None:
    m = re.search(r"/source=([^/]+)/", path)
    return m.group(1) if m else None


def temperature(con, out: Path, paid_list: str, files: list[str]) -> dict:
    """Daily high / low from every temperature source vs SNOTEL TMAX / TMIN.

    Missing is NULL: a day a source doesn't cover for TEMP_MIN_COVER_H hours
    has no high or low, and a station day without TMAX / TMIN has no truth.
    Multi-slug resorts average their faces (a temperature, unlike snow, is not
    "wherever it fell most"). Ensembles score their member median.

    2026-12-18: rebuilt to fit the runner (Verify died in this step from 2026-12-14: the one-shot hourly dedupe, a
    window function over every temperature row of every source and member, spilled past 60 GiB). The scoring is the same:
      * the truth is built first, and the forecast rows are cut to the resort/tier pairs that have truth and to the days
        the truth covers (tpairs inner-joins on exactly those, so nothing else could ever reach a score);
      * the dedupe (latest fetch wins) is a hash aggregate, arg_max over fetched_at, in place of a sort-based window;
      * the work runs one source at a time, and a big source in resort buckets (every key below carries source and
        resort_id, so each bucket is exactly the rows it would have produced in one piece).
    The old single-statement logic is kept in test_build.py and the two are compared there on a synthetic archive.
    """
    # SNOTEL daily TMAX / TMIN: the station-local day the reading starts.
    con.execute("""
    CREATE TABLE tobs AS
    WITH s AS (
      SELECT station_id, variable, valid_start, value FROM raw
      WHERE source = 'snotel' AND kind = 'observation' AND period_label = 'daily'
        AND variable IN ('temp_max', 'temp_min') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start ORDER BY fetched_at DESC) = 1
    )
    SELECT p.resort_id, p.tier, p.station_id, p.st_elev, p.pair_quality,
           CAST(timezone(r.tz, s.valid_start + INTERVAL 1 HOUR) AS DATE) AS local_date,
           max(CASE WHEN s.variable = 'temp_max' THEN s.value END) AS obs_hi,
           max(CASE WHEN s.variable = 'temp_min' THEN s.value END) AS obs_lo
    FROM s JOIN station_pairs p USING (station_id) JOIN resorts r USING (resort_id)
    WHERE p.truth_source = 'snotel'
    GROUP BY ALL""")
    # SNOTEL hourly TOBS → coldest reading 08:00–16:00 local (≥ 8 of 9 hours). Same days as tobs.
    con.execute(f"""
    CREATE TABLE tlift AS
    WITH h AS (
      SELECT station_id, valid_end AS t, value FROM raw
      WHERE source = 'snotel' AND kind = 'observation' AND period_label = 'hourly' AND variable = 'temp'
        AND value BETWEEN -50 AND 35
      QUALIFY row_number() OVER (PARTITION BY station_id, valid_end ORDER BY fetched_at DESC) = 1
    )
    SELECT p.resort_id, p.tier, CAST(timezone(r.tz, h.t) AS DATE) AS local_date, min(h.value) AS obs_lift
    FROM h JOIN station_pairs p USING (station_id) JOIN resorts r USING (resort_id)
    WHERE p.truth_source = 'snotel' AND hour(timezone(r.tz, h.t)) BETWEEN {LIFT_FROM} AND {LIFT_TO}
    GROUP BY p.resort_id, p.tier, p.station_id, local_date HAVING count(*) >= {LIFT_MIN_HOURS}""")
    con.execute("ALTER TABLE tobs ADD COLUMN obs_lift DOUBLE")
    con.execute("""UPDATE tobs SET obs_lift = l.obs_lift FROM tlift l
                   WHERE tobs.resort_id = l.resort_id AND tobs.tier = l.tier AND tobs.local_date = l.local_date""")
    # Sensor faults: out of range, or a low above the high. Dropped, counted.
    bad = con.execute("""SELECT count(*) FROM tobs WHERE obs_hi NOT BETWEEN -45 AND 35 OR obs_lo NOT BETWEEN -50 AND 30
                         OR obs_lo > obs_hi""").fetchone()[0]
    con.execute("""UPDATE tobs SET obs_hi = NULL, obs_lo = NULL WHERE obs_hi NOT BETWEEN -45 AND 35
                   OR obs_lo NOT BETWEEN -50 AND 30 OR obs_lo > obs_hi""")

    con.execute("CREATE TABLE tkeys AS SELECT DISTINCT resort_id, tier FROM tobs")


    # -------- forecasts, one source (and resort bucket) at a time
    # How many temperature rows each source has (one pass over the archive; also the guard for the per-source file lists).
    src_sql = ", ".join(f"'{x}'" for x in TEMP_SOURCES)
    base_where = (f"kind IN ('forecast', 'hindcast') AND source IN ({src_sql}) AND resort_id IS NOT NULL "
                  "AND variable IN ('temp', 'temp_max', 'temp_min') AND value IS NOT NULL AND valid_end > valid_start")
    n_all = dict(con.execute(f"SELECT source, count(*) FROM raw WHERE {base_where} GROUP BY source").fetchall())
    keys = con.execute("SELECT count(*) FROM tkeys").fetchone()[0]
    lo, hi = con.execute("SELECT min(local_date), max(local_date) FROM tobs").fetchone()
    lo_ts = f"TIMESTAMPTZ '{lo} 00:00:00+00' - INTERVAL 2 DAY" if lo else "TIMESTAMPTZ '1900-01-01 00:00:00+00'"
    hi_ts = f"TIMESTAMPTZ '{hi} 00:00:00+00' + INTERVAL 3 DAY" if hi else "TIMESTAMPTZ '2200-01-01 00:00:00+00'"
    print(f"temperature input: {sum(n_all.values()):,} hourly/period rows over {len(n_all)} sources; "
          f"{keys} resort-tiers with SNOTEL truth; truth days {lo} to {hi}", file=sys.stderr)
    by_dir: dict[str, list[str]] = {}
    for f in files:
        d = _source_of(f)
        if d in TEMP_SOURCES:
            by_dir.setdefault(d, []).append(f)
    first = True
    for srcname in sorted(n_all):
        # Read only this source's files. Proven, not assumed: the same filter over those files must find every row the
        # whole archive has for the source, or the run stops (a source filed under another folder would be missed).
        sfiles = by_dir.get(srcname, [])
        con.execute("DROP VIEW IF EXISTS fsrc_one")
        if sfiles:
            con.execute("CREATE VIEW fsrc_one AS" + _fsrc_select(
                f"read_parquet({_file_list(sfiles)}, union_by_name = true, hive_partitioning = false)"))
        else:
            con.execute("CREATE VIEW fsrc_one AS SELECT * FROM fsrc WHERE false")
        n_dir = con.execute(f"SELECT count(*) FROM fsrc_one WHERE {base_where}").fetchone()[0]
        if n_dir != n_all[srcname]:
            raise SystemExit(f"temperature: source '{srcname if srcname not in PAID else 'a paid source'}' has {n_all[srcname]} "
                             f"temperature rows in the archive but {n_dir} under its own folder; refusing to score a partial read")
        buckets = max(1, min(TEMP_MAX_BUCKETS, -(-n_all[srcname] // TEMP_CHUNK_ROWS)))
        for b in range(buckets):
            label = srcname if srcname not in PAID else "a paid source"
            con.execute(f"""
            CREATE TABLE tb AS
            WITH r0 AS (
              SELECT source, resort_id, tier, station_id, model, member, issue_key, valid_start, valid_end, variable,
                     s.kind AS kind, s.issue_ts AS issue_ts, s.elevation_m AS elevation_m, s.value AS value
              FROM (
                SELECT source, resort_id, coalesce(tier, 'mid') AS tier, coalesce(station_id, '') AS station_id,
                       coalesce(model, '') AS model, coalesce(member, -1) AS member,
                       CASE WHEN source = 'open-meteo-previous-runs' THEN period_label
                            ELSE strftime(coalesce(issued_at, fetched_at), '%Y-%m-%dT%H:%M:%SZ') END AS issue_key,
                       valid_start, valid_end, variable,
                       -- the row of the latest fetch wins, whole: kind, issue time, elevation and value come from that one row
                       arg_max(struct_pack(kind := kind,
                                           issue_ts := CASE WHEN source = 'open-meteo-previous-runs' THEN NULL
                                                            ELSE coalesce(issued_at, fetched_at) END,
                                           elevation_m := elevation_m, value := value), fetched_at) AS s
                FROM fsrc_one
                WHERE {base_where} AND source = '{srcname}'
                  AND (resort_id, coalesce(tier, 'mid')) IN (SELECT resort_id, tier FROM tkeys)
                  AND valid_end > {lo_ts} AND valid_start < {hi_ts}
                  AND hash(resort_id) % {buckets} = {b}
                GROUP BY ALL
              )
            ), per_slug AS (
              SELECT source, kind, resort_id, tier, station_id, model, member, issue_key, min(issue_ts) AS issue_ts,
                     valid_start, valid_end,
                     max(CASE WHEN variable IN ('temp', 'temp_max') THEN value END) AS hi,
                     min(CASE WHEN variable IN ('temp', 'temp_min') THEN value END) AS lo,
                     avg(elevation_m) AS elev
              FROM r0 GROUP BY ALL
            )
            SELECT source, kind, resort_id, tier, model, member, issue_key, min(issue_ts) AS issue_ts,
                   valid_start, valid_end, avg(hi) AS hi, avg(lo) AS lo, avg(elev) AS elev
            FROM per_slug GROUP BY source, kind, resort_id, tier, model, member, issue_key, valid_start, valid_end""")
            con.execute(("CREATE TABLE tday AS " if first else "INSERT INTO tday ") + TDAY_SQL.format(
                LIFT_FROM=LIFT_FROM, LIFT_TO=LIFT_TO, LIFT_MIN_HOURS=LIFT_MIN_HOURS, TEMP_MIN_COVER_H=TEMP_MIN_COVER_H))
            first = False
            con.execute("DROP TABLE tb")
            stage(con, f"temperature {label} {b + 1}/{buckets}")
    con.execute("DROP VIEW IF EXISTS fsrc_one")
    if first:
        raise SystemExit("temperature: the archive holds no temperature forecast rows")
    con.execute("""
    ALTER TABLE tday ADD COLUMN lead_day INTEGER;
    UPDATE tday SET lead_day =
      CASE WHEN source = 'open-meteo-previous-runs' THEN CAST(regexp_extract(issue_key, '(\\d+)$', 1) AS INTEGER)
           WHEN kind = 'hindcast' THEN 0
           ELSE datediff('day', CAST(timezone(tz, issue_ts) AS DATE), local_date) END;
    DELETE FROM tday WHERE lead_day < 0""")

    con.execute(f"""
    CREATE TABLE tpairs AS
    WITH l AS (
      SELECT d.*, d.source IN ({paid_list}) AS paid,
             d.source || CASE WHEN d.model <> '' THEN ':' || d.model ELSE '' END AS source_label,
             o.station_id, o.st_elev, o.pair_quality, o.obs_hi, o.obs_lo, o.obs_lift,
             CASE WHEN month(d.local_date) >= 7 THEN year(d.local_date) ELSE year(d.local_date) - 1 END AS winter
      FROM tday d JOIN tobs o USING (resort_id, tier, local_date)
    ), v AS (
      SELECT *, 'hi' AS var, hi AS fc_raw, obs_hi AS obs FROM l
      UNION ALL
      SELECT *, 'lo', lo, obs_lo FROM l
      UNION ALL
      SELECT *, 'lift', lift, obs_lift FROM l
    )
    SELECT source, paid, source_label, resort_id, region, tier, issue_key, lead_day, local_date, winter,
           CASE WHEN winter = 2024 THEN 'train' WHEN winter = 2025 THEN 'test' WHEN winter < 2024 THEN 'hist' ELSE 'live' END AS split,
           station_id, st_elev, pair_quality, elev AS fc_elev, n_members, var, fc_raw,
           fc_raw + {LAPSE_C_PER_M} * (elev - st_elev) AS fc_adj, obs
    FROM v WHERE fc_raw IS NOT NULL AND obs IS NOT NULL""")
    con.execute(f"COPY tpairs TO '{out / 'temp_pairs.parquet'}' (FORMAT parquet, COMPRESSION zstd)")

    # One forecast per source × resort × day × lead (twice-daily issues averaged).
    con.execute("""
    CREATE TABLE tdet AS
    SELECT source_label, any_value(paid) AS paid, var, split, resort_id, local_date, lead_day,
           avg(fc_adj) AS fc_adj, avg(fc_raw) AS fc_raw, any_value(obs) AS obs
    FROM tpairs WHERE pair_quality = 'strict' AND tier = 'mid'
    GROUP BY source_label, var, split, resort_id, local_date, lead_day""")
    # Preview of Brian's idea (2026-11-10, "treat temps like snowfall"): an
    # EQUAL-weight mean of the public sources. Skill weights and per-resort bias
    # correction come once these scores exist; this row shows whether even the
    # naive blend beats its members.
    con.execute(f"""
    INSERT INTO tdet
    SELECT 'blend:public-equal', false, var, split, resort_id, local_date, lead_day,
           avg(fc_adj), avg(fc_raw), any_value(obs)
    FROM tdet WHERE NOT paid AND source_label NOT LIKE 'blend:%'
    GROUP BY var, split, resort_id, local_date, lead_day HAVING count(*) >= 2""")
    F = 9 / 5
    con.execute(f"""
    CREATE TABLE temp_scores AS
    SELECT source_label, any_value(paid) AS paid, var, split, lead_day, count(*) AS n,
           count(DISTINCT resort_id) AS resorts,
           avg(fc_adj - obs) * {F} AS bias_f, avg(abs(fc_adj - obs)) * {F} AS mae_f,
           avg(abs(fc_raw - obs)) * {F} AS mae_raw_f,
           avg(CASE WHEN abs(fc_adj - obs) * {F} <= 3 THEN 1.0 ELSE 0.0 END) AS within_3f
    FROM tdet WHERE fc_adj IS NOT NULL
    GROUP BY source_label, var, split, lead_day""")
    con.execute(f"COPY (SELECT * FROM temp_scores ORDER BY ALL) TO '{out / 'temp_scores.csv'}' (HEADER)")

    # Head-to-head on the SAME resort-days: only days NWS and the app's
    # Snow-Forecast row both forecast (live period), so the sources are judged
    # on identical weather, not on whichever winter each happens to cover.
    con.execute(f"""
    CREATE TABLE temp_matched AS
    WITH k AS (
      SELECT var, resort_id, local_date, lead_day FROM tdet
      WHERE fc_adj IS NOT NULL GROUP BY ALL
      HAVING bool_or(source_label = 'nws') AND bool_or(source_label = 'snow-forecast')
    )
    SELECT t.source_label, t.var, t.lead_day, count(*) AS n, count(DISTINCT t.resort_id) AS resorts,
           avg(t.fc_adj - t.obs) * {F} AS bias_f, avg(abs(t.fc_adj - t.obs)) * {F} AS mae_f,
           avg(CASE WHEN abs(t.fc_adj - t.obs) * {F} <= 3 THEN 1.0 ELSE 0.0 END) AS within_3f
    FROM tdet t JOIN k USING (var, resort_id, local_date, lead_day)
    WHERE t.fc_adj IS NOT NULL GROUP BY ALL""")
    con.execute(f"COPY (SELECT * FROM temp_matched ORDER BY ALL) TO '{out / 'temp_matched.csv'}' (HEADER)")

    # Each resort's bias (Brian, 2026-11-11): leads 1–3 pooled, highs and lows
    # separately, per source and winter. A steady per-resort bias is the first
    # thing a per-resort correction would remove; a noisy one says leave it.
    con.execute(f"""
    CREATE TABLE temp_by_resort AS
    SELECT t.resort_id, any_value(r.region) AS region, t.source_label, any_value(t.paid) AS paid, t.var, t.split,
           count(*) AS n, avg(t.fc_adj - t.obs) * {F} AS bias_f, avg(abs(t.fc_adj - t.obs)) * {F} AS mae_f,
           stddev_samp(t.fc_adj - t.obs) * {F} AS sd_f,
           avg(CASE WHEN abs(t.fc_adj - t.obs) * {F} <= 3 THEN 1.0 ELSE 0.0 END) AS within_3f
    FROM tdet t JOIN resorts r USING (resort_id)
    WHERE t.fc_adj IS NOT NULL AND t.lead_day BETWEEN 1 AND 3
    GROUP BY t.resort_id, t.source_label, t.var, t.split""")
    con.execute(f"COPY (SELECT * FROM temp_by_resort ORDER BY ALL) TO '{out / 'temp_by_resort.csv'}' (HEADER)")

    return {
        "temp_obs_days": con.execute("SELECT count(*) FROM tobs WHERE obs_hi IS NOT NULL").fetchone()[0],
        "temp_obs_faults": bad,
        "temp_pairs": con.execute("SELECT count(*) FROM tpairs").fetchone()[0],
        "temp_fc_no_elev": con.execute("SELECT count(*) FROM tpairs WHERE fc_adj IS NULL").fetchone()[0],
        "temp_matched_days": con.execute("SELECT coalesce(max(n), 0) FROM temp_matched WHERE source_label = 'nws'").fetchone()[0],
    }


TEMP_OUTPUTS = ("temp_pairs.parquet", "temp_scores.csv", "temp_matched.csv", "temp_by_resort.csv")


def build_temperature(archive: Path, out: Path, resorts_path: Path) -> dict:
    """The temperature build, a process of its own that runs after build() has saved the snow tables in `out`.

    Reads the archive again and the station pairs build() handed over. Adds temp_pairs.parquet and the temp_*.csv files,
    the temperature section of report.md, its lines in log.txt, and temp_pairs in overlap_fingerprint.json. Always leaves
    out/temp_status.json: "ok", or "failed" with the stage and the reason, in which case no temperature file is left in
    out (nothing partial). Failures are loud: the exception still propagates and the process exits non-zero."""
    stats: dict = {}
    t0 = datetime.now(timezone.utc)
    status = {"status": "failed", "built_at": t0.strftime("%Y-%m-%dT%H:%M:%SZ"), "stage": "start",
              "error": "temperature did not finish"}
    state = _state_dir(out) / "station_pairs.parquet"
    if not (out / "log.txt").exists() or not state.exists():
        raise SystemExit(f"temperature: the snow build has not run (missing {out / 'log.txt'} or {state})")
    con = None
    tmp_dir = None
    try:
        public_log: list[str] = []
        files = _archive_files(archive, public_log)
        con, tmp_dir = _connect()
        _base_views(con, files, resorts_path)
        con.execute(f"CREATE TABLE station_pairs AS SELECT * FROM read_parquet('{state}')")
        paid_list = ", ".join(f"'{p}'" for p in PAID)
        stage(con, "temperature start")
        stats = temperature(con, out, paid_list, files)
        stage(con, "temperature done")
        log_path = out / "log.txt"
        lines = [f"{k}: {v}" for k, v in stats.items()]
        for ln in lines:
            print(ln, file=sys.stderr)
        log_path.write_text(log_path.read_text() + "\n".join(lines) + "\n")
        rep = out / "report.md"
        rep.write_text(rep.read_text().replace(TEMP_PLACEHOLDER, report_temperature(con, stats), 1))
        (out / "overlap_fingerprint.json").write_text(json.dumps(fingerprint(out), indent=1, sort_keys=True) + "\n")
        status.update(status="ok", stage="done", error=None, temp_pairs=stats["temp_pairs"])
        return stats
    except BaseException as e:
        for name in TEMP_OUTPUTS:   # nothing partial is left behind to be uploaded
            (out / name).unlink(missing_ok=True)
        status.update(stage=_STAGE[0], error=str(e).splitlines()[0][:300] if str(e) else type(e).__name__,
                      peak_spill_gib=round(_PEAK["tmp"], 1))
        raise
    finally:
        stop_peak_sampler()
        (out / "temp_status.json").write_text(json.dumps(status, indent=1, sort_keys=True) + "\n")
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def table(con, sql: str) -> str:
    rel = con.execute(sql)
    cols = [d[0] for d in rel.description]
    rows = rel.fetchall()
    if not rows:
        return "_no rows_\n"
    fmt = lambda v: "—" if v is None else (f"{v:.2f}" if isinstance(v, float) else str(v))
    lines = ["| " + " | ".join(cols) + " |", "|" + "---|" * len(cols)]
    lines += ["| " + " | ".join(fmt(v) for v in r) + " |" for r in rows]
    return "\n".join(lines) + "\n"


TEMP_PLACEHOLDER = ("\n## Temperature: NOT BUILT IN THIS RUN\n\n"
                    "The temperature table is built by its own later step. If this notice is still here, that step failed or did not run: "
                    "no temperature numbers below are current (see temp_status.json).\n")


def report(con, stats: dict) -> str:
    a = stats["alignment"]
    parts = [
        "# Verification table — first report\n",
        "PRIVATE: contains paid-source scores. Mid tier, strict station pairs only.\n",
        "## Coverage\n",
        f"- Forecast days: {stats['forecast_days']:,}; with truth: {stats['pairs_with_truth']:,}",
        f"- Resorts with a strict station pair (mid; BC ASWS {stats['resorts_with_strict_pair_bc']}): {stats['resorts_with_strict_pair']} of {stats['resorts_total']} "
        f"(any pair: {stats['resorts_with_any_pair']})",
        f"- SNOTEL day alignment used: {a['used']}-of-day (r start {a['r_start']:.3f} vs end {a['r_end']:.3f}, n {a['n']:,})",
        f"- Daily gains dropped as sensor faults: {stats['sensor_flags']}; resort-report days: {stats['ots_days']}\n",
        "## Station pairs (mid tier)\n",
        table(con, "SELECT resort_id, truth_source, station_name, round(km, 1) AS km, delev AS delev_m, pair_quality FROM station_pairs WHERE tier = 'mid' ORDER BY pair_quality DESC, resort_id"),
        "\n## Liquid ≥ 10 mm/day, judged on 2025-26 (test), all regions: CSI by lead day\n",
        table(con, """PIVOT (SELECT source_label, lead_day, round(csi, 2) AS csi FROM scores
                      WHERE space = 'liquid' AND threshold = 10 AND split = 'test' AND region = 'ALL' AND lead_day <= 7)
                      ON lead_day USING any_value(csi) GROUP BY source_label ORDER BY source_label"""),
        "\n## Snow ≥ 15 cm/day (depth gain), 2025-26, all regions: CSI by lead day\n",
        table(con, """PIVOT (SELECT source_label, lead_day, round(csi, 2) AS csi FROM scores
                      WHERE space = 'snow' AND threshold = 15 AND split = 'test' AND region = 'ALL' AND lead_day <= 7)
                      ON lead_day USING any_value(csi) GROUP BY source_label ORDER BY source_label"""),
        "\n## Volume ratio (forecast ÷ observed liquid), lead day 1, both past winters, by region\n",
        "Above 1 = forecasts too wet. The research expects global models to run dry in the West.\n",
        table(con, """PIVOT (SELECT source_label, region, round(sum(volume_ratio * n) / sum(n), 2) AS r FROM scores
                      WHERE space = 'liquid' AND threshold = 2.5 AND lead_day = 1 AND split IN ('train', 'test')
                      AND region <> 'ALL' GROUP BY ALL) ON region USING any_value(r) GROUP BY source_label"""),
        "\n## Sample size: observed events per region (liquid, lead day 1, test winter)\n",
        table(con, """SELECT region, threshold, max(events) AS events, max(resorts) AS resorts FROM scores
                      WHERE space = 'liquid' AND lead_day = 1 AND split = 'test' GROUP BY ALL ORDER BY region, threshold"""),
        "\n## Every source, lead 0 (shortest lead — the only footing where the hindcast compares)\n",
        table(con, """SELECT source_label, space, threshold, n, events, round(pod, 2) pod, round(far, 2) far,
                      round(csi, 2) csi, round(freq_bias, 2) bias, round(mae, 2) mae, thin FROM scores
                      WHERE lead_day = 0 AND region = 'ALL' AND split IN ('test') ORDER BY space, threshold, source_label"""),
        TEMP_PLACEHOLDER,
    ]
    return "\n".join(parts) + "\n"


def report_temperature(con, stats: dict) -> str:
    parts = [
        "\n## Temperature: which source is closest at ski elevation\n",
        f"Truth: SNOTEL daily TMAX/TMIN at strict mid pairs. Forecasts moved to the station's elevation at "
        f"{LAPSE_C_PER_M * 1000:.1f} °C/km. °F. Station days with TMAX: {stats['temp_obs_days']:,} "
        f"(faults dropped: {stats['temp_obs_faults']}); forecast pairs: {stats['temp_pairs']:,} "
        f"(no forecast elevation, unadjusted: {stats['temp_fc_no_elev']:,}).\n",
        "SNOTEL thermometers read warm in deep cold (extended-range sensor), so trust the RANKING of sources more than "
        "the absolute bias of the lows.\n",
        "\n### Head-to-head: identical resort-days where NWS and Snow-Forecast both forecast (daily high, MAE °F)\n",
        table(con, """PIVOT (SELECT source_label, lead_day, round(mae_f, 1) AS mae FROM temp_matched
                      WHERE var = 'hi' AND lead_day <= 6) ON lead_day USING any_value(mae) GROUP BY source_label ORDER BY source_label"""),
        "\nSame days, n and bias (+ = forecast too warm), lead 1:\n",
        table(con, """SELECT source_label, var, n, resorts, round(bias_f, 1) AS bias_f, round(mae_f, 1) AS mae_f,
                      round(within_3f, 2) AS within_3f FROM temp_matched WHERE lead_day = 1 ORDER BY var, mae_f"""),
        "\n### Each resort's bias, °F (+ = forecast too warm), leads 1–3 pooled, 2025-26 test winter\n",
        "Elevation-adjusted to the station. The equal-weight public blend and the three backfilled models.\n",
        table(con, """PIVOT (SELECT resort_id, region, source_label || ' ' || var AS col, round(bias_f, 1) AS b
                      FROM temp_by_resort WHERE split = 'test' AND (source_label LIKE 'blend:%'
                        OR source_label LIKE 'open-meteo-previous-runs:%'))
                      ON col USING any_value(b) GROUP BY resort_id, region ORDER BY region, resort_id"""),
        "\n### Each resort's bias this season, NWS vs Snow-Forecast, °F, leads 1–3 (few days per resort — indicative only)\n",
        table(con, """PIVOT (SELECT resort_id, region, source_label || ' ' || var || ' (n)' AS col,
                             printf('%+.1f (%d)', bias_f, n) AS b
                      FROM temp_by_resort WHERE split = 'live' AND source_label IN ('nws', 'snow-forecast'))
                      ON col USING any_value(b) GROUP BY resort_id, region ORDER BY region, resort_id"""),
        "\n### Past winters (no NWS archive then): daily high MAE °F by lead, 2025-26 test winter\n",
        table(con, """PIVOT (SELECT source_label, lead_day, round(mae_f, 1) AS mae FROM temp_scores
                      WHERE var = 'hi' AND split = 'test' AND lead_day <= 7) ON lead_day USING any_value(mae)
                      GROUP BY source_label ORDER BY source_label"""),
        "\nBias °F, daily high and low, lead 1, test winter (elevation-adjusted; raw MAE beside it):\n",
        table(con, """SELECT source_label, var, n, round(bias_f, 1) AS bias_f, round(mae_f, 1) AS mae_f,
                      round(mae_raw_f, 1) AS mae_raw_f FROM temp_scores
                      WHERE split = 'test' AND lead_day = 1 ORDER BY var, mae_f"""),
    ]
    return "\n".join(parts) + "\n"


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("archive", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--resorts", type=Path, default=Path("src/data/resorts.json"))
    ap.add_argument("--temperature", action="store_true",
                    help="build the temperature table (run after the snow build, as its own process)")
    a = ap.parse_args()
    what = "TEMPERATURE" if a.temperature else "VERIFY"
    try:
        if a.temperature:
            build_temperature(a.archive, a.out, a.resorts)
        else:
            build(a.archive, a.out, a.resorts)
    except duckdb.OutOfMemoryException as e:
        # Loud, and says where.
        if a.temperature:
            msg = (f"TEMPERATURE BUILD OUT OF WORKING SPACE at stage '{_STAGE[0]}' (memory_limit {MEMORY_LIMIT}, max temp "
                   f"{MAX_TEMP}, threads {THREADS}). The snow tables were built before this step and are NOT affected; "
                   f"no temperature file was written, so temperature scores are missing, not current. "
                   f"DuckDB said: {str(e).splitlines()[0]}")
            with open(a.out / "log.txt", "a") as fh:
                fh.write(msg + "\n")
        else:
            msg = (f"VERIFY BUILD OUT OF WORKING SPACE at stage '{_STAGE[0]}' (memory_limit {MEMORY_LIMIT}, max temp {MAX_TEMP}, "
                   f"threads {THREADS}). The archive outgrew the build's intermediate tables. No scores were written. "
                   f"DuckDB said: {str(e).splitlines()[0]}")
            a.out.mkdir(parents=True, exist_ok=True)
            (a.out / "log.txt").write_text(msg + "\n")
        print(f"::error title={what.lower()}: out of working space::{msg}")
        raise SystemExit(msg)
