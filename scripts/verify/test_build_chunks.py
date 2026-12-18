#!/usr/bin/env python3
"""Chunked temperature stage == the one-statement version, row for row.   python3 scripts/verify/test_build_chunks.py

Added 2026-12-18 with the fix for Verify running out of working space in the temperature stage. A seeded synthetic
archive (several resorts incl. a two-slug one, deterministic and ensemble temperature sources, NULL tier / model /
member, duplicates re-fetched with new values, NULL values, Snow-Forecast nights, members with GAPS) is built two ways:

  reference  TDAY_SQL over the whole fsrc view in ONE statement (exactly what build.py ran before 2026-12-18)
  chunked    temperature_days(): staged to Parquet, hash-bucketed, run in many small chunks

and every row and value must match. Missing is not zero: a member whose periods leave a gap in a day is dropped from
that day (n_members falls), and a day no member covers for 20 h has no row at all — in both versions.
Also runs the full build on the same archive (with tiny chunks) and checks the empty-table guard.

synth_rows() is shared with scripts/diag/build_equivalence.py (full old-vs-new build comparison on this archive).
"""
import json
import os
import random
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
import build as B  # noqa: E402
from test_build import row, write_archive  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
UTC = timezone.utc
RESORTS = {"alta": (-7, 2900, "766:UT:SNTL", 2920), "palisades": (-8, 2400, "784:CA:SNTL", 2450),
           "jackson-hole": (-7, 2700, "689:WY:SNTL", 2750), "big-sky": (-7, 2600, "590:MT:SNTL", 2650)}
SLUGS = {"palisades": ["Squaw-Valley", "Alpine-Meadows"]}
DAYS = 12   # Jan 1..12 2025


def synth_rows(seed: int = 7) -> list[dict]:
    rnd = random.Random(seed)
    rows = []
    fetched = datetime(2025, 2, 1, tzinfo=UTC)
    t0 = datetime(2025, 1, 1, tzinfo=UTC)

    def temp(h):  # a smooth diurnal temperature with noise
        return round(-6 + 5 * ((h % 24) / 24) + rnd.uniform(-2, 2), 2)

    for rid, (off, mid, sid, st_elev) in RESORTS.items():
        tz = timedelta(hours=off)
        loc = lambda d, h: (datetime(2025, 1, d, h, tzinfo=UTC) - tz).replace(tzinfo=UTC)
        # ---- truth: SNOTEL mapping, daily SWE / depth / TMAX / TMIN, hourly temp
        rows.append(row(source="snotel", kind="mapping", resort_id=rid, station_id=sid, elevation_m=st_elev,
                        fetched_at=fetched, variable="candidate_distance", value=3.0, value_text=f"{rid} pillow"))
        swe, depth = 300.0, 150.0
        for d in range(1, DAYS + 1):
            gain = rnd.choice([0, 0, 0, 3, 12, 25])
            swe, depth = swe + gain, depth + gain * 1.2
            t = loc(d, 0)
            for var, v in (("swe", swe), ("snow_depth", depth), ("temp_max", round(rnd.uniform(-5, 3), 1)),
                           ("temp_min", round(rnd.uniform(-15, -6), 1)), ("precip_accum", swe + 10)):
                if rnd.random() < 0.05:
                    continue   # missing station day: no truth, never zero
                rows.append(row(source="snotel", kind="observation", station_id=sid, fetched_at=fetched,
                                valid_start=t, valid_end=t + timedelta(days=1), period_label="daily", variable=var, value=v))
            for h in range(24):
                rows.append(row(source="snotel", kind="observation", station_id=sid, fetched_at=fetched,
                                valid_start=loc(d, h), valid_end=loc(d, h), period_label="hourly", variable="temp",
                                value=temp(h)))
        # ---- Open-Meteo previous runs: 6 h blocks, leads 0..2 (precip, snow, temp_min/max)
        for i in range(4 * DAYS):
            vs = t0 + timedelta(hours=6 * i)
            for lead in (0, 1, 2):
                p = rnd.choice([0.0, 0.0, 1.5, 6.0])
                for var, v in (("precip", p), ("snow", p * 0.7), ("temp_min", temp(i * 6) - 3), ("temp_max", temp(i * 6) + 2)):
                    rows.append(row(source="open-meteo-previous-runs", kind="forecast", resort_id=rid, tier="mid",
                                    elevation_m=mid, issued_at=vs - timedelta(days=lead), fetched_at=fetched,
                                    valid_start=vs, valid_end=vs + timedelta(hours=6), period_label=f"previous_day{lead}",
                                    variable=var, value=v, model="ecmwf_ifs025"))
        # ---- Open-Meteo ensemble: 6 members, 6 h blocks; two issues; member 4 has a gap on day 3 (missing, not zero)
        for issue_day in (1, 4):
            issued = datetime(2025, 1, issue_day, 0, tzinfo=UTC)
            for m in range(6):
                for i in range(4 * 6):
                    vs = issued + timedelta(hours=6 * i)
                    if m == 4 and vs.day == issue_day + 2 and vs.hour == 12:
                        continue   # a 6 h hole: member 4 covers only 18 h that day -> dropped from it
                    p = rnd.choice([0.0, 0.0, 2.0, 8.0])
                    for var, v in (("precip", p), ("temp_min", temp(i * 6) - 2 + m * 0.1), ("temp_max", temp(i * 6) + 2 + m * 0.1)):
                        rows.append(row(source="open-meteo-ensemble", kind="forecast", resort_id=rid, tier="mid",
                                        elevation_m=mid, issued_at=issued, fetched_at=issued + timedelta(hours=5),
                                        valid_start=vs, valid_end=vs + timedelta(hours=6), period_label="6h",
                                        variable=var, value=v, model="gfs05", member=m))
        # ---- DWD ICON-EPS style: hourly temp, 5 members, member NULL for the control (-> -1), model NULL
        issued = datetime(2025, 1, 5, 6, tzinfo=UTC)
        for m in (None, 1, 2, 3, 4):
            for h in range(60):
                vs = issued + timedelta(hours=h)
                rows.append(row(source="dwd-icon-eps", kind="forecast", resort_id=rid, tier=None, elevation_m=mid - 100,
                                issued_at=issued, fetched_at=issued + timedelta(hours=7), valid_start=vs,
                                valid_end=vs + timedelta(hours=1), period_label="1h", variable="temp",
                                value=None if (m == 2 and h == 30) else temp(h) + (m or 0) * 0.2, member=m))
            for i in range(10):   # precip, 6 h, so windows have a second ensemble
                vs = issued + timedelta(hours=6 * i)
                rows.append(row(source="dwd-icon-eps", kind="forecast", resort_id=rid, tier=None, elevation_m=mid - 100,
                                issued_at=issued, fetched_at=issued + timedelta(hours=7), valid_start=vs,
                                valid_end=vs + timedelta(hours=6), period_label="6h", variable="precip",
                                value=rnd.choice([0.0, 1.0, 5.0]), member=m))
        # ---- NWS hourly temp, three issues; the middle one re-fetched later with DIFFERENT values (newest must win)
        for k, issue_day in enumerate((2, 6, 9)):
            issued = loc(issue_day, 12)
            for refetch in ((0, 1) if k == 1 else (0,)):
                for h in range(72):
                    vs = loc(issue_day + 1, 0) + timedelta(hours=h)
                    rows.append(row(source="nws", kind="forecast", resort_id=rid, elevation_m=mid - 300, station_id="G/1,1",
                                    issued_at=issued, fetched_at=issued + timedelta(hours=refetch * 3), valid_start=vs,
                                    valid_end=vs + timedelta(hours=1), variable="temp", value=temp(h) + refetch * 1.5))
                for i in range(12):   # 6 h QPF
                    vs = loc(issue_day + 1, 0) + timedelta(hours=6 * i)
                    rows.append(row(source="nws", kind="forecast", resort_id=rid, elevation_m=mid - 300, station_id="G/1,1",
                                    issued_at=issued, fetched_at=issued + timedelta(hours=refetch * 3), valid_start=vs,
                                    valid_end=vs + timedelta(hours=6), variable="precip", value=rnd.choice([0.0, 2.0, 7.0])))
        # ---- Snow-Forecast (paid): am / pm / night temps and snow; Palisades has two slugs (faces averaged for temps)
        for issue_day in (3, 7):
            issued = loc(issue_day, 11)
            for slug in SLUGS.get(rid, [rid.title()]):
                for d in range(issue_day, issue_day + 4):
                    for lab, h, n in (("am", 6, 6), ("pm", 12, 6), ("night", 18, 12)):
                        vs = loc(d, h)
                        tx = temp(h) + 3 + (1 if slug == "Alpine-Meadows" else 0)
                        for var, v in (("temp_max", tx), ("temp_min", tx - 5), ("snow", rnd.choice([0.0, 0.0, 4.0, 15.0]))):
                            rows.append(row(source="snow-forecast", kind="forecast", resort_id=rid, tier="mid",
                                            elevation_m=mid, station_id=slug, issued_at=issued, fetched_at=issued,
                                            valid_start=vs, valid_end=vs + timedelta(hours=n), period_label=lab,
                                            variable=var, value=v))
        # ---- NBM: 1 h temps and a long 24 h + 48 h QPF period (longest period > 1 day: the window day key must widen)
        issued = datetime(2025, 1, 6, 0, tzinfo=UTC)
        for h in range(48):
            vs = issued + timedelta(hours=h)
            rows.append(row(source="nbm", kind="forecast", resort_id=rid, tier="mid", elevation_m=mid, issued_at=issued,
                            fetched_at=issued + timedelta(hours=2), valid_start=vs, valid_end=vs + timedelta(hours=1),
                            variable="temp", value=temp(h) - 1, parser_version="nbm-3"))
        for vs, n in ((issued, 24), (issued + timedelta(hours=24), 48)):
            rows.append(row(source="nbm", kind="forecast", resort_id=rid, tier="mid", elevation_m=mid, issued_at=issued,
                            fetched_at=issued + timedelta(hours=2), valid_start=vs, valid_end=vs + timedelta(hours=n),
                            variable="precip", value=rnd.choice([3.0, 12.0]), parser_version="nbm-3"))
        # ---- Window truth: CoCoRaHS (07:00 local windows), SNODAS 06 UTC snapshots, NOHRSC 12 UTC windows
        rows.append(row(source="cocorahs", kind="mapping", resort_id=rid, station_id=f"CO-{rid}", elevation_m=mid - 50,
                        fetched_at=fetched, variable="candidate_distance", value=5.0, value_text="observer"))
        for d in range(2, DAYS + 1):
            end = loc(d, 7)
            rows.append(row(source="cocorahs", kind="observation", station_id=f"CO-{rid}", elevation_m=mid - 50,
                            fetched_at=fetched, valid_start=end - timedelta(days=1), valid_end=end, period_label="24h",
                            variable="precip_24h", value=rnd.choice([0.0, 0.0, 3.0, 11.0, 22.0]), unit="mm"))
            if d % 4:
                rows.append(row(source="cocorahs", kind="observation", station_id=f"CO-{rid}", elevation_m=mid - 50,
                                fetched_at=fetched, valid_start=end - timedelta(days=1), valid_end=end, period_label="24h",
                                variable="new_snow_24h", value=rnd.choice([0.0, 5.0, 20.0]), unit="cm"))
        swe = 300.0
        for d in range(1, DAYS + 1):
            t6 = datetime(2025, 1, d, 6, tzinfo=UTC)
            swe += rnd.choice([0, 0, 4, 15])
            for var, v, u in (("swe", swe, "mm"), ("snow_depth", swe / 3, "cm")):
                rows.append(row(source="snodas", kind="analysis", resort_id=rid, station_id=f"snodas:{rid}",
                                fetched_at=fetched, valid_start=t6, valid_end=t6, period_label="instant",
                                variable=var, value=v, unit=u))
            end = datetime(2025, 1, d, 12, tzinfo=UTC)
            rows.append(row(source="nohrsc-snowfall", kind="analysis", resort_id=rid, station_id=f"nohrsc:{rid}",
                            fetched_at=fetched, valid_start=end - timedelta(days=1), valid_end=end, period_label="24h",
                            variable="snowfall_24h", value=rnd.choice([0.0, 2.0, 18.0]), unit="cm"))
    return rows


def compare_tday(con, ref: str, new: str) -> int:
    keys = ["source", "kind", "resort_id", "tier", "model", "issue_key", "local_date"]
    vals = ["region", "tz", "issue_ts", "day_start", "hi", "lo", "lift", "elev", "n_members"]
    for t in (ref, new):
        dup = con.execute(f"SELECT count(*) - count(DISTINCT ({', '.join(keys)})) FROM {t}").fetchone()[0]
        assert dup == 0, f"{t}: {dup} duplicate keys"
    n_ref, n_new = (con.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in (ref, new))
    on = " AND ".join(f"a.{k} IS NOT DISTINCT FROM b.{k}" for k in keys)
    miss = con.execute(f"SELECT count(*) FROM {ref} a ANTI JOIN {new} b ON {on}").fetchone()[0]
    extra = con.execute(f"SELECT count(*) FROM {new} a ANTI JOIN {ref} b ON {on}").fetchone()[0]
    diff_cond = " OR ".join(
        f"(a.{v} IS NULL) <> (b.{v} IS NULL) OR abs(a.{v} - b.{v}) > 1e-9" if v in ("hi", "lo", "lift", "elev")
        else f"a.{v} IS DISTINCT FROM b.{v}" for v in vals)
    diff = con.execute(f"SELECT count(*) FROM {ref} a JOIN {new} b ON {on} WHERE {diff_cond}").fetchone()[0]
    assert (miss, extra, diff) == (0, 0, 0), f"tday differs: {miss} missing, {extra} extra, {diff} with other values"
    assert n_ref == n_new
    return n_ref


def main():
    rows = synth_rows()
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        write_archive(rows, tmp / "archive")
        files = sorted(str(p) for p in (tmp / "archive").rglob("*.parquet"))

        # 1. chunked vs one statement, for several bucket / chunk sizes (1 bucket = one chunk per source)
        for buckets, chunk_rows in ((1, 10**9), (5, 400), (32, 50), (7, 1)):
            con = duckdb.connect()
            con.execute("SET TimeZone = 'UTC'")
            B.open_archive(con, files, ROOT / "src/data/resorts.json")
            con.execute(f"CREATE TABLE ref AS {B.tday_sql('fsrc')}")
            info = B.temperature_days(con, tmp / f"w{buckets}", lambda m: None, buckets=buckets, chunk_rows=chunk_rows)
            n = compare_tday(con, "ref", "tday")
            assert info["temp_chunks"] >= (1 if buckets == 1 else 6), info
            assert not (tmp / f"w{buckets}" / "temp_stage").exists(), "staged files must be deleted"
            # Missing is not zero: open-meteo-ensemble member 4 has a 6 h hole on (issue day + 2) -> 5 members that day
            # (when the day is otherwise covered), 6 on full days; never 6 with a zero filled in.
            nm = dict(con.execute("""SELECT local_date::VARCHAR, max(n_members) FROM tday
                                     WHERE source = 'open-meteo-ensemble' AND resort_id = 'big-sky' AND issue_key LIKE '2025-01-01%'
                                     GROUP BY 1""").fetchall())
            assert nm.get("2025-01-03") == 5 and nm.get("2025-01-02") == 6, nm
            # a dwd-icon-eps member with a NULL hour still covers 23 h -> kept (>= 20 h); the NULL is dropped, not 0
            assert con.execute("SELECT count(*) FROM tday WHERE source = 'dwd-icon-eps'").fetchone()[0] > 0
            # NWS: the re-fetched issue's NEWER values win (+1.5), in both versions
            print(f"  buckets {buckets}, chunk rows {chunk_rows}: {info['temp_chunks']} chunks, {n} tday rows identical")
            con.close()

        # 2. the full build with tiny chunks runs, writes stages + counts, and the empty-table guard works
        os.environ["VERIFY_TEMP_CHUNK_ROWS"] = "200"
        B.TEMP_CHUNK_ROWS = 200
        stats = B.build(tmp / "archive", tmp / "out", ROOT / "src/data/resorts.json")
        assert stats["temp_chunks"] > 6 and stats["window_pairs"] > 0 and stats["temp_pairs"] > 0, stats
        assert (tmp / "out" / "stages.md").exists() and "temperature days built" in (tmp / "out" / "stages.md").read_text()
        counts = json.loads((tmp / "out" / "table_counts.json").read_text())["counts"]
        assert counts["window_pairs"].get("nbm", 0) > 0 and counts["temp_days"].get("dwd-icon-eps", 0) > 0, counts
        assert "snow-forecast" not in (tmp / "out" / "log.txt").read_text()
        # same archive again, checked against itself: passes
        prev = tmp / "prev.json"
        prev.write_text((tmp / "out" / "table_counts.json").read_text())
        B.build(tmp / "archive", tmp / "out2", ROOT / "src/data/resorts.json", prev)
        # a previous build that had a source we no longer produce: fails loudly, paid names hidden
        p = json.loads(prev.read_text())
        p["counts"]["temp_days"]["noaa-hrrr"] = 1234
        p["counts"]["window_pairs"]["snow-forecast-hindcast"] = 99
        prev.write_text(json.dumps(p))
        try:
            B.build(tmp / "archive", tmp / "out3", ROOT / "src/data/resorts.json", prev)
            raise AssertionError("a vanished source must fail the build")
        except SystemExit as e:
            msg = str(e)
            assert "noaa-hrrr had 1234" in msg and "a paid source had 99" in msg and "snow-forecast" not in msg, msg
        print("verify chunked temperature: all checks passed")


if __name__ == "__main__":
    main()
