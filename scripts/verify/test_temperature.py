#!/usr/bin/env python3
"""Equivalence test for the rebuilt temperature step.  python3 scripts/verify/test_temperature.py

2026-12-18: build.temperature() was rewritten to fit the runner (hash-aggregate dedupe, one source / resort bucket at a
time, forecast rows cut to the resort-tiers and days that have truth). legacy_temperature.py holds the old single-statement
function. Here both run over the same synthetic archive and must give the same scores, to rounding:
temp_pairs.parquet, temp_scores.csv, temp_matched.csv, temp_by_resort.csv.

The archive is built to hit every place the two could differ: ensemble members; a value re-fetched later (latest wins);
a re-fetch whose elevation / kind differ; two faces of one resort (Palisades); a bot tier; hourly rows (lift-hours low),
6-hour periods, Snow-Forecast's night; previous-runs labels; a hindcast; a resort with no SNOTEL truth; forecast rows
outside the days SNOTEL covers; a partial day. Run once with one bucket and once forcing several buckets per source.
"""
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
import build as B  # noqa: E402
from legacy_temperature import temperature as temperature_legacy  # noqa: E402
from test_build import MST, PST, ROOT, UTC, local, row, write_archive  # noqa: E402

OUTPUTS = ("temp_pairs.parquet", "temp_scores.csv", "temp_matched.csv", "temp_by_resort.csv")


def make_rows():
    rows = []
    fetched = datetime(2025, 2, 1, tzinfo=UTC)
    # SNOTEL for Alta and Palisades: a mid-tier station each, daily TMAX / TMIN Jan 1–10, hourly TOBS on Jan 7.
    for rid, sid, elev in (("alta", "766:UT:SNTL", 2920), ("palisades", "540:CA:SNTL", 2400)):
        rows.append(row(source="snotel", kind="mapping", resort_id=rid, station_id=sid, elevation_m=elev,
                        fetched_at=fetched, variable="candidate_distance", value=3.0, value_text="Station"))
        off = MST if rid == "alta" else PST
        for d in range(1, 11):
            t = local(d, 0, off)
            for var, v in (("temp_max", 0.0 - d * 0.1), ("temp_min", -8.0 - d * 0.2)):
                rows.append(row(source="snotel", kind="observation", station_id=sid, fetched_at=fetched,
                                valid_start=t, valid_end=t + timedelta(days=1), period_label="daily", variable=var, value=v))
        for h in range(24):
            t = local(7, h, off)
            rows.append(row(source="snotel", kind="observation", station_id=sid, fetched_at=fetched, valid_start=t,
                            valid_end=t, period_label="hourly", variable="temp", value=-15.0 if h == 3 else -5.0 - h * 0.1))
    # Snow-side inputs the snow build needs before temperature can run: SWE / depth at Alta and one wet forecast block.
    swe, depth = 300.0, 150.0
    for d in range(1, 11):
        if d == 4:
            swe, depth = swe + 20, depth + 25
        t = local(d, 0, MST)
        for var, v in (("swe", swe), ("snow_depth", depth)):
            rows.append(row(source="snotel", kind="observation", station_id="766:UT:SNTL", fetched_at=fetched,
                            valid_start=t, valid_end=t + timedelta(days=1), period_label="daily", variable=var, value=v))
    for i in range(4 * 10):
        vs = datetime(2025, 1, 1, tzinfo=UTC) + timedelta(hours=6 * i)
        wet = vs == datetime(2025, 1, 3, 12, tzinfo=UTC)
        for var, v in (("precip", 20.0 if wet else 0.0), ("snow", 14.0 if wet else 0.0)):
            rows.append(row(source="open-meteo-previous-runs", kind="forecast", resort_id="alta", tier="mid", elevation_m=2900,
                            issued_at=vs, fetched_at=fetched, valid_start=vs, valid_end=vs + timedelta(hours=6),
                            period_label="previous_day0", variable=var, value=v, model="ecmwf_ifs025"))
    # Tier elevations (the mode of Snow-Forecast's own rows): Alta mid 2900, bot 2600; Palisades mid 2400.
    for rid, tier, elev, off in (("alta", "mid", 2900, MST), ("alta", "bot", 2600, MST), ("palisades", "mid", 2400, PST)):
        vs = local(5, 6, off)
        rows.append(row(source="snow-forecast", kind="forecast", resort_id=rid, tier=tier, elevation_m=elev,
                        station_id="X", issued_at=vs, fetched_at=vs, valid_start=vs, valid_end=vs + timedelta(hours=6),
                        period_label="am", variable="snow", value=0.0))
    # Open-Meteo ensemble: 5 members, hourly, Alta mid + bot, Jan 5–9, issued Jan 4 12:00 UTC and Jan 5 00:00 UTC.
    for issue in (datetime(2025, 1, 4, 12, tzinfo=UTC), datetime(2025, 1, 5, 0, tzinfo=UTC)):
        for m in range(5):
            for tier, shift in (("mid", 0.0), ("bot", 2.0)):
                for h in range(0, 96):
                    vs = datetime(2025, 1, 5, 0, tzinfo=UTC) + timedelta(hours=h)
                    v = -4.0 + 0.3 * m + 0.05 * h % 5 - shift
                    rows.append(row(source="open-meteo-ensemble", kind="forecast", resort_id="alta", tier=tier,
                                    elevation_m=2900 if tier == "mid" else 2600, issued_at=issue, fetched_at=issue,
                                    valid_start=vs, valid_end=vs + timedelta(hours=1), variable="temp", value=v,
                                    model="gfs_ens", member=m))
    # The same hours fetched again later with other values (latest fetch must win): members 0–2, mid tier, Jan 6 local day.
    later = datetime(2025, 1, 5, 6, tzinfo=UTC)
    for m in range(3):
        for h in range(24, 61):
            vs = datetime(2025, 1, 5, 0, tzinfo=UTC) + timedelta(hours=h)
            rows.append(row(source="open-meteo-ensemble", kind="forecast", resort_id="alta", tier="mid", elevation_m=None,
                            issued_at=datetime(2025, 1, 4, 12, tzinfo=UTC), fetched_at=later, valid_start=vs,
                            valid_end=vs + timedelta(hours=1), variable="temp", value=10.0 + m, model="gfs_ens", member=m))
    # NWS hourly for Alta (elevation 2520) and Palisades; two issues.
    for rid, off, elev in (("alta", MST, 2520), ("palisades", PST, 2000)):
        for issue_h in (6, 18):
            iss = local(5, issue_h, off)
            for h in range(0, 60):
                vs = local(6, 0, off) + timedelta(hours=h)
                rows.append(row(source="nws", kind="forecast", resort_id=rid, elevation_m=elev, station_id="G/1,1",
                                issued_at=iss, fetched_at=iss, valid_start=vs, valid_end=vs + timedelta(hours=1),
                                variable="temp", value=2.0 + 0.1 * h - issue_h * 0.05))
    # Open-Meteo previous runs (period_label = issue key, no issue time): 6 h blocks, temp_max / temp_min, 3 leads.
    for lead in (0, 1, 2):
        for i in range(4 * 8):
            vs = datetime(2025, 1, 2, 0, tzinfo=UTC) + timedelta(hours=6 * i)
            for var, v in (("temp_max", 1.0 + lead * 0.5 + 0.1 * i), ("temp_min", -6.0 - lead * 0.3)):
                rows.append(row(source="open-meteo-previous-runs", kind="forecast", resort_id="alta", tier="mid",
                                elevation_m=2900, issued_at=vs - timedelta(days=lead), fetched_at=fetched, valid_start=vs,
                                valid_end=vs + timedelta(hours=6), period_label=f"previous_day{lead}", variable=var,
                                value=v, model="ecmwf_ifs025"))
    # Snow-Forecast: Palisades, two faces (station_ids) averaged; periods incl. a night; plus a hindcast at Alta.
    iss = local(5, 11, PST)
    for face, adj in (("Squaw-Valley", 0.0), ("Alpine-Meadows", 3.0)):
        for d, lab, h, n in ((5, "night", 18, 12), (6, "am", 6, 6), (6, "pm", 12, 6), (6, "night", 18, 12),
                             (7, "am", 6, 6), (7, "pm", 12, 6), (7, "night", 18, 12)):
            vs = local(d, h, PST)
            for var, v in (("temp_max", 2.0 + adj + d * 0.1), ("temp_min", -4.0 + adj)):
                rows.append(row(source="snow-forecast", kind="forecast", resort_id="palisades", tier="mid", elevation_m=2400,
                                station_id=face, issued_at=iss, fetched_at=iss, valid_start=vs,
                                valid_end=vs + timedelta(hours=n), period_label=lab, variable=var, value=v))
    for d in range(2, 9):
        for lab, h, n in (("am", 6, 6), ("pm", 12, 6), ("night", 18, 12)):
            vs = local(d, h, MST)
            for var, v in (("temp_max", 1.5 + d * 0.2), ("temp_min", -7.0)):
                rows.append(row(source="snow-forecast-hindcast", kind="hindcast", resort_id="alta", tier="mid",
                                elevation_m=2900, station_id="Alta", fetched_at=fetched, valid_start=vs,
                                valid_end=vs + timedelta(hours=n), period_label=lab, variable=var, value=v))
    # A later fetch of one hindcast period flagged as a forecast (kind comes from the latest row).
    vs = local(4, 12, MST)
    rows.append(row(source="snow-forecast-hindcast", kind="forecast", resort_id="alta", tier="mid", elevation_m=2910,
                    station_id="Alta", fetched_at=fetched + timedelta(days=1), valid_start=vs,
                    valid_end=vs + timedelta(hours=6), period_label="pm", variable="temp_max", value=9.0))
    # A resort with no SNOTEL truth (Revelstoke: BC pillow only): must never reach a score.
    for h in range(48):
        vs = local(6, 0, PST) + timedelta(hours=h)
        rows.append(row(source="nws", kind="forecast", resort_id="revelstoke", elevation_m=1900, station_id="YVR/1,1",
                        issued_at=local(5, 12, PST), fetched_at=local(5, 12, PST), valid_start=vs,
                        valid_end=vs + timedelta(hours=1), variable="temp", value=-3.0))
    # Forecast rows outside the days SNOTEL covers (Dec 2024 and Feb 2025): cannot pair, must not matter.
    for day in (datetime(2024, 12, 20, tzinfo=UTC), datetime(2025, 2, 20, tzinfo=UTC)):
        for h in range(24):
            vs = day + timedelta(hours=h)
            rows.append(row(source="nws", kind="forecast", resort_id="alta", elevation_m=2520, station_id="SLC/1,1",
                            issued_at=day - timedelta(hours=12), fetched_at=day - timedelta(hours=12), valid_start=vs,
                            valid_end=vs + timedelta(hours=1), variable="temp", value=1.0))
    # A partial day (only 10 hours of the 8th): no high / low.
    for h in range(10):
        vs = local(8, 0, MST) + timedelta(hours=h)
        rows.append(row(source="nws", kind="forecast", resort_id="alta", elevation_m=2520, station_id="SLC/9,9",
                        issued_at=local(7, 12, MST), fetched_at=local(7, 12, MST), valid_start=vs,
                        valid_end=vs + timedelta(hours=1), variable="temp", value=3.0))
    return rows


def run(buckets_rows: str):
    rows = make_rows()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        write_archive(rows, tmp / "archive")
        resorts = ROOT / "src/data/resorts.json"
        import os
        os.environ["VERIFY_TEMP_CHUNK_ROWS"] = buckets_rows
        B.TEMP_CHUNK_ROWS = int(buckets_rows)
        B.build(tmp / "archive", tmp / "out", resorts)
        B.build_temperature(tmp / "archive", tmp / "out", resorts)
        assert '"status": "ok"' in (tmp / "out" / "temp_status.json").read_text()

        # the old logic over the same archive and the same station pairs
        old = tmp / "old"
        old.mkdir()
        files = B._archive_files(tmp / "archive", [])
        con, tdir = B._connect()
        B._base_views(con, files, resorts)
        con.execute(f"CREATE TABLE station_pairs AS SELECT * FROM read_parquet('{B._state_dir(tmp / 'out') / 'station_pairs.parquet'}')")
        temperature_legacy(con, old, ", ".join(f"'{p}'" for p in B.PAID))
        B.stop_peak_sampler()

        q = duckdb.connect()
        q.execute("SET TimeZone = 'UTC'")

        def load(d, name):
            f = d / name
            return (f"read_parquet('{f}')" if name.endswith(".parquet") else f"read_csv_auto('{f}', header = true)")

        def norm(rel):  # round every double, so summation order cannot show
            cols = [c[0] for c in q.execute(f"DESCRIBE SELECT * FROM {rel}").fetchall()]
            types = [c[1] for c in q.execute(f"DESCRIBE SELECT * FROM {rel}").fetchall()]
            sel = ", ".join(f"round({c}, 6) AS {c}" if t == "DOUBLE" else c for c, t in zip(cols, types))
            return f"(SELECT {sel} FROM {rel})"

        checked = {}
        for name in OUTPUTS:
            a, b = norm(load(tmp / "out", name)), norm(load(old, name))
            n_new = q.execute(f"SELECT count(*) FROM {a}").fetchone()[0]
            n_old = q.execute(f"SELECT count(*) FROM {b}").fetchone()[0]
            assert n_new == n_old and n_new > 0, (name, n_new, n_old)
            only_new = q.execute(f"SELECT * FROM {a} EXCEPT SELECT * FROM {b}").fetchall()
            only_old = q.execute(f"SELECT * FROM {b} EXCEPT SELECT * FROM {a}").fetchall()
            assert not only_new and not only_old, (name, only_new[:3], only_old[:3])
            checked[name] = n_new
        # coverage of the test itself: the cases above are really in the compared output
        tp = load(tmp / "out", "temp_pairs.parquet")
        srcs = {r[0] for r in q.execute(f"SELECT DISTINCT source FROM {tp}").fetchall()}
        assert {"open-meteo-ensemble", "nws", "open-meteo-previous-runs", "snow-forecast", "snow-forecast-hindcast"} <= srcs, srcs
        assert q.execute(f"SELECT count(*) FROM {tp} WHERE resort_id = 'revelstoke'").fetchone()[0] == 0
        assert q.execute(f"SELECT count(*) FROM {tp} WHERE var = 'lift'").fetchone()[0] > 0
        assert q.execute(f"SELECT count(DISTINCT tier) FROM {tp}").fetchone()[0] >= 1
        # latest fetch wins: three of five members re-fetched at +10 °C for the whole local day, so the median low
        # that day is +11 (the middle one), not the roughly -3 °C the first fetch gave.
        lo6 = q.execute(f"SELECT min(fc_raw) FROM {tp} WHERE source = 'open-meteo-ensemble' AND var = 'lo' "
                        "AND local_date = DATE '2025-01-06' AND tier = 'mid' AND issue_key LIKE '2025-01-04%'").fetchone()[0]
        assert lo6 is not None and lo6 > 9.0, lo6
        # and the fingerprint tool covers temp_pairs, equal on both sides
        from fingerprint import fingerprint
        fp = fingerprint(tmp / "out", "2025-12-31")
        assert fp["temp_pairs"]["rows"] == checked["temp_pairs.parquet"], fp["temp_pairs"]["rows"]
        fp_old = fingerprint(old, "2025-12-31")
        assert fp_old["temp_pairs"] == fp["temp_pairs"], "temp_pairs fingerprint differs between old and new logic"
        con.close()
        return checked


def test_failure_is_loud_and_clean():
    """A temperature failure must leave the snow tables, no temperature file, and a status that says failed."""
    rows = make_rows()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        write_archive(rows, tmp / "archive")
        resorts = ROOT / "src/data/resorts.json"
        B.build(tmp / "archive", tmp / "out", resorts)
        snow = {p.name: p.stat().st_size for p in (tmp / "out").iterdir() if p.is_file()}
        (tmp / "out" / "temp_pairs.parquet").write_bytes(b"partial")   # a leftover must be removed on failure
        orig = B.temperature

        def boom(*a, **k):
            raise duckdb.OutOfMemoryException("Out of Memory Error: simulated (59.9 GiB/60.0 GiB used)")
        B.temperature = boom
        try:
            B.build_temperature(tmp / "archive", tmp / "out", resorts)
            raise AssertionError("a failing temperature step did not raise")
        except duckdb.OutOfMemoryException:
            pass
        finally:
            B.temperature = orig
        out = tmp / "out"
        st = (out / "temp_status.json").read_text()
        assert '"status": "failed"' in st and "simulated" in st, st
        assert not any((out / n).exists() for n in OUTPUTS), "partial temperature output left behind"
        for name, size in snow.items():
            if name not in ("temp_pairs.parquet",):
                assert (out / name).exists() and (out / name).stat().st_size == size, f"{name} changed by a failed temperature step"
        assert "NOT BUILT IN THIS RUN" in (out / "report.md").read_text()
        # a missing station hand-off is refused, not scored
        (B._state_dir(out) / "station_pairs.parquet").unlink()
        try:
            B.build_temperature(tmp / "archive", out, resorts)
            raise AssertionError("ran without the snow build's hand-off")
        except SystemExit as e:
            assert "snow build has not run" in str(e)


def test_partial_source_folder_is_refused():
    """A source whose rows are not all under its own folder must stop the run, not be half scored."""
    rows = make_rows()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        write_archive(rows, tmp / "archive")
        resorts = ROOT / "src/data/resorts.json"
        B.build(tmp / "archive", tmp / "out", resorts)
        (tmp / "archive" / "source=nws").rename(tmp / "archive" / "source=misfiled")
        try:
            B.build_temperature(tmp / "archive", tmp / "out", resorts)
            raise AssertionError("a misfiled source was scored")
        except SystemExit as e:
            assert "refusing to score a partial read" in str(e), e
        assert not (tmp / "out" / "temp_pairs.parquet").exists()
        assert '"status": "failed"' in (tmp / "out" / "temp_status.json").read_text()


if __name__ == "__main__":
    n1 = run("25000000")   # one bucket per source
    n2 = run("40")         # many resort buckets per source: still the same rows
    assert n1 == n2, (n1, n2)
    test_failure_is_loud_and_clean()
    test_partial_source_folder_is_refused()
    print(f"temperature equivalence: new == old on {n1}; failure and misfiled-source checks passed")
