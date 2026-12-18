"""The temperature build as it was until 2026-12-17 (one statement over every hourly row), kept ONLY so
test_temperature.py can prove the rebuilt, chunked temperature() in build.py gives the same scores. Not used by Verify.
Unchanged apart from this header and the import line."""
from pathlib import Path

from build import (LAPSE_C_PER_M, LIFT_FROM, LIFT_MIN_HOURS, LIFT_TO, TEMP_MIN_COVER_H, TEMP_SOURCES)  # noqa: F401


def temperature(con, out: Path, paid_list: str) -> dict:
    """Daily high / low from every temperature source vs SNOTEL TMAX / TMIN.

    Missing is NULL: a day a source doesn't cover for TEMP_MIN_COVER_H hours
    has no high or low, and a station day without TMAX / TMIN has no truth.
    Multi-slug resorts average their faces (a temperature, unlike snow, is not
    "wherever it fell most"). Ensembles score their member median.
    """
    src = ", ".join(f"'{x}'" for x in TEMP_SOURCES)
    con.execute(f"""
    CREATE TABLE tb AS
    WITH r0 AS (
      SELECT source, kind, resort_id, coalesce(tier, 'mid') AS tier, coalesce(station_id, '') AS station_id,
             coalesce(model, '') AS model, coalesce(member, -1) AS member,
             CASE WHEN source = 'open-meteo-previous-runs' THEN period_label
                  ELSE strftime(coalesce(issued_at, fetched_at), '%Y-%m-%dT%H:%M:%SZ') END AS issue_key,
             CASE WHEN source = 'open-meteo-previous-runs' THEN NULL ELSE coalesce(issued_at, fetched_at) END AS issue_ts,
             valid_start, valid_end, variable, value, elevation_m
      FROM fsrc
      WHERE kind IN ('forecast', 'hindcast') AND source IN ({src}) AND resort_id IS NOT NULL
        AND variable IN ('temp', 'temp_max', 'temp_min') AND value IS NOT NULL AND valid_end > valid_start
      QUALIFY row_number() OVER (
        PARTITION BY source, resort_id, tier, station_id, model, member, issue_key, valid_start, valid_end, variable
        ORDER BY fetched_at DESC) = 1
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
    con.execute(f"""
    CREATE TABLE tday AS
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
    GROUP BY source, kind, resort_id, region, tz, tier, model, issue_key, local_date""")
    con.execute("""
    ALTER TABLE tday ADD COLUMN lead_day INTEGER;
    UPDATE tday SET lead_day =
      CASE WHEN source = 'open-meteo-previous-runs' THEN CAST(regexp_extract(issue_key, '(\\d+)$', 1) AS INTEGER)
           WHEN kind = 'hindcast' THEN 0
           ELSE datediff('day', CAST(timezone(tz, issue_ts) AS DATE), local_date) END;
    DELETE FROM tday WHERE lead_day < 0""")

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
