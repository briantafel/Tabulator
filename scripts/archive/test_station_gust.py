"""station_gust.py: config, rows, gaps, resume and the match comparison. No network."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

import station_gust as sg

UTC = timezone.utc
C = datetime(2025, 1, 15, 18, tzinfo=UTC)
SET = tuple((s, 37.4644, -106.8044) if la is None else (s, la, lo) for s, la, lo in sg.STATIONS)  # KCPW filled in
PTS = {s: (i, la, lo) for i, (s, la, lo) in enumerate(SET)}


def test_config_counts_match_the_spec():
    assert len(sg.cycles_of("hrrr")) == 906 and len(sg.cycles_of("nbm")) == 366
    assert 906 * len(sg.SOURCES["hrrr"]["hours"]) * len(sg.STATIONS) == 45300
    assert sorted({c.year + (c.month > 6) for c in sg.cycles_of("hrrr")}) == [2022, 2023, 2024, 2025, 2026]
    assert 366 * len(sg.SOURCES["nbm"]["hours"]) * len(sg.STATIONS) == 16470
    assert all(c.hour == 18 for m in sg.SOURCES for c in sg.cycles_of(m))


def test_stations_equal_the_prereg_when_it_is_here():
    p = Path(__file__).resolve().parents[1] / "wind" / "prereg.json"
    if not p.exists():
        pytest.skip("prereg.json is on branch claude/wind-prereg, not merged here yet")
    pre = json.loads(p.read_text())
    theirs = {s["station_id"]: (s["lat"], s["lon"]) for s in pre["station_pool"]["stations"]}
    assert list(theirs) == [s for s, _, _ in sg.STATIONS]
    assert all(theirs[s] == (la, lo) for s, la, lo in sg.STATIONS if la is not None)
    for m, cfg in sg.SOURCES.items():
        assert tuple(pre["sources"][m]["forecast_hours"]) == cfg["hours"]
        assert pre["sources"][m]["cycle_utc"] == cfg["cycle"]


def test_rows_are_instants_in_kmh_and_a_hole_is_no_row():
    vals = {21: np.array([10.0, np.nan, 0.0, 5.0, 20.0])}
    rows, holes = sg.rows_of("nbm", C, vals, PTS, "2026-12-24T00:00:00Z", "r")
    assert holes == ["iem:KCCU@f021"] and len(rows) == 4
    r = rows[0]
    assert (r["source"], r["variable"], r["unit"], r["value"], r["station_id"]) == ("station-gust", "gust_inst", "km/h", 36.0, "iem:KCPW")
    assert r["valid_start"] == r["valid_end"] == "2025-01-16T15:00:00Z" and r["issued_at"] == "2025-01-15T18:00:00Z"
    assert r["resort_id"] is None and r["tier"] is None and r["period_label"] == "instant" and r["member"] is None
    assert rows[1]["value"] == 0.0   # a forecast calm is a value; only a missing one is left out


def test_implausible_value_stops_the_run():
    with pytest.raises(RuntimeError, match="implausible"):
        sg.rows_of("hrrr", C, {20: np.array([200.0, 1, 1, 1, 1])}, PTS, "t", "r")


def test_compare_wants_every_block_on_both_sides():
    assert sg.compare({"a": 10.0, "b": 20.0}, {"a": 10.01, "b": 20.0}) == (2, [])
    n, bad = sg.compare({"a": 10.0, "b": 20.0}, {"a": 10.02, "c": 1.0})
    assert n == 0 and len(bad) == 3


def test_block_maxima_use_the_collectors_functions():
    c = datetime(2025, 1, 15, 12, tzinfo=UTC)
    assert sg.block_maxima("nbm", c, {3: np.array([1.0]), 6: np.array([2.0])}) == {"2025-01-15T12:00:00Z": 7.2}
    hrrr = {l: np.array([float(l)]) for l in range(1, 7)}
    assert sg.block_maxima("hrrr", c.replace(hour=18), hrrr) == {"2025-01-15T18:00:00Z": 21.6}


@pytest.fixture
def fake(monkeypatch, tmp_path):
    """Two HRRR runs of one month; no network, no bucket."""
    uploads, state = [], {"done": set(), "lack": set(), "boom": set()}
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(sg, "STATIONS", SET)
    monkeypatch.setattr(sg, "cycles_of", lambda m: [C, C + timedelta(days=1)])
    monkeypatch.setattr(sg, "done_keys", lambda: state["done"])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: PTS)

    def locate(m, cycle, hours):
        if cycle.day in state["boom"]:
            raise RuntimeError("503")
        return {h: None if (cycle.day, h) in state["lack"] else ("u", (0, 1)) for h in hours}

    monkeypatch.setattr(sg, "locate", locate)
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: np.full(5, 10.0) for h, r in refs.items() if r})
    monkeypatch.setattr(sg.subprocess, "run", lambda *a, **k: None)

    def upload(src, key, *extra):
        uploads.append((key, sorted(p.name for p in Path(src).rglob("*") if p.is_file())))

    monkeypatch.setattr(sg, "upload", upload)
    return tmp_path, uploads, state


def markers(work):
    return {p.stem: json.loads(p.read_text()) for p in work.rglob("markers/*.json")}


def test_a_missing_hour_is_recorded_and_has_no_row(fake):
    work, uploads, state = fake
    state["lack"] = {(15, 20)}
    assert sg.pull(work, ["hrrr"], False, 0) == 0
    m = markers(work)["hrrr-2025011518"]
    assert m["missing_hours"] == [20] and m["rows"] == 45
    assert uploads[-1][0] == "station-gust/done/"   # markers go after the rows


def test_marked_runs_are_skipped(fake):
    work, uploads, state = fake
    state["done"] = {"hrrr-2025011518", "hrrr-2025011618"}
    assert sg.pull(work, ["hrrr"], False, 0) == 0 and uploads == []


def test_a_failed_run_is_loud_and_unmarked_and_the_other_goes_up(fake):
    work, uploads, state = fake
    state["boom"] = {15}
    assert sg.pull(work, ["hrrr"], False, 0) == 1
    assert list(markers(work)) == ["hrrr-2025011618"]


def test_a_month_with_nothing_at_all_is_not_marked(fake):
    work, uploads, state = fake
    state["lack"] = {(d, h) for d in (15, 16) for h in sg.SOURCES["hrrr"]["hours"]}
    assert sg.pull(work, ["hrrr"], False, 0) == 1 and uploads == []


def test_dry_run_uploads_nothing_and_limit_is_dry_only(fake):
    work, uploads, state = fake
    assert sg.pull(work, ["hrrr"], True, 1) == 0 and uploads == []
    with pytest.raises(SystemExit):
        sg.pull(work, ["hrrr"], False, 1)


def test_verify_does_not_pick_the_rows_up():
    """scripts/verify/build.py chooses forecasts by source name; this one is in neither list."""
    text = (Path(__file__).resolve().parents[1] / "verify" / "build.py").read_text()
    assert sg.SOURCE not in text


def test_nbm_takes_only_the_plain_gust_line_and_exactly_one():
    plain = "1:0:d=2025:GUST:10 m above ground:21 hour fcst:"
    spread = "2:100:d=2025:GUST:10 m above ground:21 hour fcst:ens std dev"
    prob = "3:200:d=2025:GUST:10 m above ground:21 hour fcst:prob >17.49:prob fcst 1/1"
    pct = "4:300:d=2025:GUST:10 m above ground:21 hour fcst:50% level"
    assert sg.nbm_gust_line("\n".join([plain, spread, prob, pct]), 21) == (0, 99)
    assert sg.nbm_gust_line("\n".join([spread, prob, pct]), 21) is None
    assert sg.nbm_gust_line("\n".join([plain, plain.replace("1:0:", "2:100:")]), 21) is None


def test_kcpw_is_pending_and_a_real_pull_refuses_before_asking_for_anything(monkeypatch, tmp_path):
    assert sg.pending() == ["iem:KCPW"] and len(sg.points()) == 4
    monkeypatch.setenv("R2_BUCKET", "b")
    for name in ("done_keys", "locate", "upload"):
        monkeypatch.setattr(sg, name, lambda *a, **k: pytest.fail("touched before refusing"))
    with pytest.raises(SystemExit, match="REFUSED.*KCPW"):
        sg.pull(tmp_path, ["hrrr"], False, 0)


def test_no_gust_value_is_printed(fake, capsys, monkeypatch):
    work, uploads, state = fake
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: np.full(5, 12.3456) for h, r in refs.items() if r})
    assert sg.pull(work, ["hrrr"], True, 0) == 0
    out = capsys.readouterr()
    text = out.out + out.err
    assert "100 rows" in text and "44.4" not in text and "km/h" not in text
    with pytest.raises(RuntimeError) as e:
        sg.rows_of("hrrr", C, {20: np.full(5, 200.0)}, PTS, "t", "r")
    assert "720" not in str(e.value)


def test_a_changed_grid_fails_that_month(fake, monkeypatch):
    work, uploads, state = fake
    monkeypatch.setattr(sg, "cycles_of", lambda m: [C, C + timedelta(days=31)])
    grids = iter([PTS, {k: (v[0] + 1, v[1], v[2]) for k, v in PTS.items()}])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: next(grids))
    assert sg.pull(work, ["hrrr"], False, 0) == 1
    assert list(markers(work)) == ["hrrr-2025011518"]


def test_layout_passes_only_when_field_grid_and_rows_agree(fake, monkeypatch, capsys):
    work = fake[0]
    monkeypatch.setattr(sg, "message_keys", lambda ref: {"shortName": "gust"})
    assert sg.layout(work) == 0
    calls = iter([{"shortName": "gust"}] * 10 + [{"shortName": "other"}] * 30)
    monkeypatch.setattr(sg, "message_keys", lambda ref: next(calls))
    assert sg.layout(work) == 1
    assert "km/h" not in capsys.readouterr().err
