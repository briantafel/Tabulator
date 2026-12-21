"""Tests for wind_dedupe.py: python3 -m pytest -q scripts/archive/test_wind_dedupe.py (or run the file)."""
import gzip
import json
from datetime import datetime, timedelta, timezone
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).parent


def row(station, variable, valid_end, value, period="10min", kind="observation"):
    return {"source": "wind-obs", "kind": kind, "station_id": station, "variable": variable, "valid_end": valid_end,
            "valid_start": valid_end, "period_label": period, "value": value, "unit": "km/h", "fetched_at": "2026-12-18T10:00:00Z",
            "run_id": "r", "parser_version": "p"}


def write(path, rows):
    with gzip.open(path, "wt") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")


def archive(tmp_path, rows):
    d = tmp_path / "rows"
    d.mkdir()
    write(d / "wind-obs.ndjson.gz", rows)
    subprocess.run([sys.executable, str(HERE / "to_parquet.py"), str(d), str(tmp_path / "arch"), "run1", "2026-12"], check=True, capture_output=True)
    return tmp_path / "arch"


def test_only_observations_not_already_archived_are_kept(tmp_path):
    arch = archive(tmp_path, [row("eccc:1", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 12),
                              row("eccc:1", "wind_gust_max", "2026-12-18T09:50:00.000Z", 31)])
    new = tmp_path / "new.ndjson.gz"
    write(new, [row("eccc:1", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 12),     # already archived
                row("eccc:1", "wind_speed_mean", "2026-12-18T10:00:00.000Z", 14),     # new time
                row("eccc:2", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 9),      # new station
                row("eccc:1", "wind_gust_hourly_max", "2026-12-18T09:50:00.000Z", 40, period="1hr-max")])   # new variable
    out = tmp_path / "out"
    r = subprocess.run([sys.executable, str(HERE / "wind_dedupe.py"), str(arch), str(new), str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert "4 rows in, 1 already archived, 3 to write" in r.stdout
    kept = [json.loads(l) for l in gzip.open(out / "2026-12" / "wind-obs.ndjson.gz", "rt")]
    assert sorted((k["station_id"], k["variable"], k["valid_end"][:16].replace(" ", "T")) for k in kept) == [
        ("eccc:1", "wind_gust_hourly_max", "2026-12-18T09:50"), ("eccc:1", "wind_speed_mean", "2026-12-18T10:00"), ("eccc:2", "wind_speed_mean", "2026-12-18T09:50")]


def test_rows_go_to_the_month_of_the_observation(tmp_path):
    arch = archive(tmp_path, [row("eccc:9", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 1)])
    new = tmp_path / "new.ndjson.gz"
    write(new, [row("eccc:1", "wind_speed_mean", "2026-11-30T23:50:00.000Z", 5), row("eccc:1", "wind_speed_mean", "2026-12-01T00:10:00.000Z", 6)])
    out = tmp_path / "out"
    subprocess.run([sys.executable, str(HERE / "wind_dedupe.py"), str(arch), str(new), str(out)], check=True, capture_output=True)
    assert sorted(p.name for p in out.iterdir()) == ["2026-11", "2026-12"]


def test_rerun_after_upload_adds_nothing(tmp_path):
    rows = [row("eccc:1", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 12)]
    arch = archive(tmp_path, rows)
    new = tmp_path / "new.ndjson.gz"
    write(new, rows)
    out = tmp_path / "out"
    r = subprocess.run([sys.executable, str(HERE / "wind_dedupe.py"), str(arch), str(new), str(out)], capture_output=True, text=True)
    assert "1 already archived, 0 to write" in r.stdout


def test_an_empty_archive_dir_is_refused_not_treated_as_nothing_archived(tmp_path):
    (tmp_path / "empty").mkdir()
    new = tmp_path / "new.ndjson.gz"
    write(new, [row("eccc:1", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 12)])
    r = subprocess.run([sys.executable, str(HERE / "wind_dedupe.py"), str(tmp_path / "empty"), str(new), str(tmp_path / "o")], capture_output=True, text=True)
    assert r.returncode == 2 and "refusing" in r.stderr


def run_dedupe(tmp_path, arch, new):
    return subprocess.run([sys.executable, str(HERE / "wind_dedupe.py"), str(arch), str(new), str(tmp_path / "out")], capture_output=True, text=True)


def test_decimals_after_a_long_run_of_whole_numbers_survive_exactly(tmp_path):
    # DuckDB infers column types from the first 20,480 rows; whole numbers there used to make later decimals round (12.57 -> 13).
    arch = archive(tmp_path, [row("eccc:archived", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 1)])
    new = tmp_path / "new.ndjson.gz"
    whole = [row("eccc:1", "wind_speed_mean", (datetime(2026, 11, 1, tzinfo=timezone.utc) + timedelta(minutes=10 * i)).strftime("%Y-%m-%dT%H:%M:00.000Z"), 10) for i in range(20600)]
    decimals = [row("eccc:2", "wind_speed_mean", f"2026-12-19T{h:02d}:00:00.000Z", v) for h, v in enumerate([12.57, 0.5, 33.333, 7.25])]
    write(new, whole + decimals)
    r = run_dedupe(tmp_path, arch, new)
    assert r.returncode == 0, r.stderr
    assert "20604 rows in, 0 already archived, 20604 to write" in r.stdout
    kept = [json.loads(l) for l in gzip.open(tmp_path / "out" / "2026-12" / "wind-obs.ndjson.gz", "rt")]
    got = sorted(k["value"] for k in kept if k["station_id"] == "eccc:2")
    assert got == [0.5, 7.25, 12.57, 33.333]


def test_a_value_that_does_not_fit_its_type_fails_loudly_not_cast(tmp_path):
    arch = archive(tmp_path, [row("eccc:9", "wind_speed_mean", "2026-12-18T09:50:00.000Z", 1)])
    new = tmp_path / "new.ndjson.gz"
    write(new, [row("eccc:1", "wind_speed_mean", "2026-12-18T10:00:00.000Z", "not a number")])
    r = run_dedupe(tmp_path, arch, new)
    assert r.returncode != 0
    assert not (tmp_path / "out").exists()
    new2 = tmp_path / "new2.ndjson.gz"
    bad = row("eccc:1", "wind_speed_mean", "2026-12-18T10:00:00.000Z", 5)
    bad["elevation_m"] = 12.5      # INTEGER column: must not be rounded to 12 or 13
    write(new2, [bad])
    r = run_dedupe(tmp_path, arch, new2)
    assert r.returncode != 0 and not (tmp_path / "out").exists()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
