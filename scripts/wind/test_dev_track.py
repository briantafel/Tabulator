"""The development track's pull and scorer on made-up data in a folder. No network, no bucket, no real reading."""
from __future__ import annotations

import json
import math
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "archive"))
import dev_guard as g  # noqa: E402
import dev_score as s  # noqa: E402
import wind_core as c  # noqa: E402
import wind_dev_pull as p  # noqa: E402

UTC = timezone.utc


def meta(lat, lon, **kw):
    return {"pool": "past", "name": "x", "lat": lat, "lon": lon, "elev_m": 3000, "ground_m": 3000.0, "lower_share": 0.5,
            "zone": "America/Denver", "region": "Colorado", "kind": "high", "live_nws": True, **kw}


OPEN = meta(44.0, -100.0)
LOCKED = next(x for x in g.locked_stations() if x["id"] == "HDP")
L = {"m": {k: s.LOCKED_M for k in s.KINDS}}


def fit_record(store, kinds=None):
    s.put_json(store, "wind/dev/score/past-20270101T000000Z-x/fit.json", {"fits": {"D0": L}, "reading_kinds": kinds or {}})


# ---------------------------------------------------------------- the lock
def test_lock_check_passes_and_stops_when_the_guard_lets_anything_through(monkeypatch):
    assert p.lock_check(datetime(2026, 1, 1, tzinfo=UTC)) == 15
    monkeypatch.setattr(p.guard, "allowed", lambda *a: True)
    with pytest.raises(SystemExit, match="lock is not working"):
        p.lock_check(datetime(2027, 1, 1, tzinfo=UTC))


def test_locked_readings_and_forecasts_are_dropped_before_anything_counts():
    stations = {"nws:HDP": meta(LOCKED["lat"], LOCKED["lon"]), "nws:ZZZ": OPEN}
    now, before = datetime(2027, 1, 10, 18, tzinfo=UTC), datetime(2026, 1, 10, 18, tzinfo=UTC)
    rows = [(sid, "nws", "wind_gust_max", t, "obs", 10.0, 1.0, "r") for sid in stations for t in (before, now)]
    reports, n, *_ = s.open_reports(rows, stations, {k: "nws" for k in stations}, {})
    assert [t for t, *_ in reports["nws:HDP"]] == [before] and len(reports["nws:ZZZ"]) == 2
    assert n["refused by the guard"] == 1
    fc = [{"station_id": sid, "model": "hrrr", "issued_at": t, "valid_end": t, "fetched_at": t, "gust_kmh": 1.0}
          for sid in stations for t in (before, now)]
    index, refused, _ = s.forecast_index(fc, stations)
    assert refused == 1 and ("hrrr", "nws:HDP", now, now) not in index


def test_nothing_is_written_outside_wind_dev(tmp_path):
    f = tmp_path / "f"
    f.write_text("x")
    store = p.DevStore(str(tmp_path / "bucket"))
    for key in ("archive/source=wind-obs/x", "wind/looks/x", "wind/dev/../looks/x"):
        with pytest.raises(SystemExit, match="writes only under"):
            store.put_new(key, f)
    store.put_new("wind/dev/x", f)


def test_open_stations_leave_out_the_locked_and_their_neighbours_this_winter():
    all_ = {"nws:HDP": meta(LOCKED["lat"], LOCKED["lon"]), "nws:NEAR": meta(LOCKED["lat"] + 0.01, LOCKED["lon"]),
            "nws:ZZZ": OPEN, "hads:OFF": meta(45.0, -101.0, live_nws=False)}
    assert list(p.open_stations(all_, datetime(2027, 1, 1, tzinfo=UTC))) == ["nws:ZZZ"]


# ---------------------------------------------------------------- the pull
NX, NY = p.HRRR_NX, 9


class Fake:
    """A made-up source on a 3 km grid around 44 N, 100 W."""

    def __init__(self, missing_hours=(), nan_cell=None):
        self.asked, self.missing, self.nan_cell, self.bytes = [], set(missing_hours), nan_cell, 0
        jj, ii = np.meshgrid(np.arange(NY), np.arange(NX), indexing="ij")
        self.lat = (44.0 + (jj - 4) * 3000 / 111195).ravel()
        self.lon = (-100.0 + (ii - 900) * 3000 / (111195 * math.cos(math.radians(44.0)))).ravel()

    def urls(self, model, cycle):
        return {h: f"{model}/{cycle:%Y%m%d}/{h}" for h in p.HOURS[model] if h not in self.missing}

    def messages(self, model, url, lead):
        self.asked.append(url)
        out = {}
        for var, level in p.wanted_lines(model):
            value = 1500.0 * (1 + p.LEVELS.index(int(level.split()[0]))) if var == "HGT" else 10.0
            out[(var, level)] = np.full(NX * NY, value)
        if self.nan_cell is not None:
            out[p.wanted_lines(model)[0]][self.nan_cell] = math.nan
        return out

    def grid(self, model, url, lead):
        return self.lat, self.lon, np.full(NX * NY, 2900.0) if model == "hrrr" else None


def query(store_dir, sql):
    import duckdb
    return duckdb.connect().execute(sql.format(f"read_parquet('{store_dir}/wind/dev/forecast/**/*.parquet')")).fetchall()


def test_pull_writes_rows_marks_runs_and_takes_only_what_is_missing(tmp_path):
    store, work, said = p.DevStore(str(tmp_path / "b")), tmp_path / "w", []
    work.mkdir()
    runs = [datetime(2022, 1, 1, 18, tzinfo=UTC), datetime(2022, 1, 2, 18, tzinfo=UTC)]
    one = {"nws:ZZZ": OPEN}
    assert p.pull(store, work, "hrrr", runs[:1], one, said.append, source=Fake(missing_hours=(30,))) == 0
    got = query(tmp_path / "b", "SELECT count(*), max(gust_kmh), max(gust_5x5_max_kmh), max(len(gust_5x5_kmh)) FROM {}")
    assert got == [(12, 36.0, 36.0, 25)]
    marker = json.loads(next((tmp_path / "b/wind/dev/done").iterdir()).read_text())
    assert marker["missing_hours"] == [30] and marker["rows"] == 12
    src, two = Fake(), {**one, "nws:YYY": meta(44.0, -99.9)}
    assert p.pull(store, work, "hrrr", runs, two, said.append, source=src) == 0
    by = query(tmp_path / "b", "SELECT station_id, count(*) FROM {} GROUP BY 1 ORDER BY 1")
    assert by == [("nws:YYY", 26), ("nws:ZZZ", 25)]   # the first run is not asked again for ZZZ
    src2 = Fake()
    assert p.pull(store, work, "hrrr", runs, two, said.append, source=src2) == 0 and src2.asked == []


def test_a_null_is_never_zero_and_a_locked_cell_is_not_stored(tmp_path):
    cell = 4 * NX + 900
    grids = {}
    got = p.one_run(Fake(nan_cell=cell + 1), "hrrr", datetime(2022, 1, 1, 18, tzinfo=UTC), {"nws:ZZZ": OPEN}, grids, "t", "r")
    row = got["rows"][0]
    assert row["gust_kmh"] == 36.0 and row["gust_3x3_max_kmh"] is None and row["gust_5x5_kmh"][13] is None
    fields = {k: np.full(NX * NY, 10.0) for k in p.wanted_lines("hrrr")}
    at = {"nws:ZZZ": {"cell": cell, "lat": 44.0, "lon": -100.0, "ground": 2900.0,
                      "around": [cell + j * NX + i for j in range(-2, 3) for i in range(-2, 3)],
                      "closed": [k == 0 for k in range(25)]}}
    for year, hidden in ((2022, False), (2027, True)):
        rows, _, _ = p.rows_for("hrrr", datetime(year, 1, 1, 18, tzinfo=UTC), 20, fields, at, {"nws:ZZZ": OPEN}, "t", "r")
        assert (rows[0]["gust_5x5_kmh"][0] is None) == hidden


def test_a_run_with_no_file_at_all_is_not_marked_and_fails_loudly(tmp_path):
    store, work, said = p.DevStore(str(tmp_path / "b")), tmp_path / "w", []
    work.mkdir()
    code = p.pull(store, work, "hrrr", [datetime(2022, 1, 1, 18, tzinfo=UTC)], {"nws:ZZZ": OPEN}, said.append,
                  source=Fake(missing_hours=p.HOURS["hrrr"]))
    assert code == 1 and not (tmp_path / "b").exists() and any("FAILED" in x for x in said)


def test_the_station_file_is_the_designs_list_and_kinds_of_place():
    import dev_stations
    held = p.stations()
    assert set(held) == set(dev_stations.wanted()) and sum(v["pool"] == "past" for v in held.values()) == 45
    assert not {"rwis:XMSNV", "hads:YLWM8", "rwis:VT014", "rwis:WSDNV"} & set(held)
    assert all(v["kind"] == dev_stations.kind_of(v["lower_share"]) for v in held.values())
    assert [dev_stations.kind_of(x) for x in (0.8, 0.79, 0.5, 0.49)] == ["high", "middle", "middle", "low"]
    assert p.PULLED == ("hrrr",)


def test_past_runs_are_the_past_tests_dates():
    assert sum(len(p.winter_runs("hrrr", w)) for w in p.WINTERS) == 906
    assert sum(len(p.winter_runs("nbm", w)) for w in p.NBM_WINTERS) == 366
    with pytest.raises(SystemExit):
        p.winter_runs("nbm", "2021-22")


# ---------------------------------------------------------------- the scorer
def test_the_forecast_day_has_every_hour_in_every_zone_and_is_never_filled():
    for zone in ("America/Denver", "America/Los_Angeles", "America/New_York"):
        for day in (date(2025, 1, 10), date(2025, 4, 10)):
            assert len(s.lift_instants(day, zone)[1]) == 9, (zone, day)
    run, ts = s.lift_instants(date(2025, 1, 10), "America/Denver")
    row = {"gust_kmh": 50.0, "gust_3x3_max_kmh": 60.0, "gust_5x5_max_kmh": 70.0, "model_ground_m": 2900.0, "wind80_kmh": 20.0,
           **{f"wind{x}_kmh": 40.0 for x in (850, 700, 500)}, "height850_m": 1500.0, "height700_m": 3020.0, "height500_m": 5600.0}
    fc = {("hrrr", "x", run, t): row for t in ts}
    got = s.day_forecast(fc, "x", {**OPEN, "elev_m": 9999}, date(2025, 1, 10))   # the ground height, not the listed one
    assert (got["f"], got["f3"], got["dz"]) == (50.0, 60.0, pytest.approx(0.1))
    assert s.d4_value(got, 0.0) == 50.0 and s.d4_value(got, 2.0) > 50.0
    del fc[("hrrr", "x", run, ts[3])]
    assert math.isnan(s.day_forecast(fc, "x", OPEN, date(2025, 1, 10))["f"])


def test_free_wind_is_read_at_the_station_height_from_the_levels_above_ground():
    row = {"model_ground_m": 2900.0, "wind80_kmh": 20.0, "wind850_kmh": 99.0, "height850_m": 1500.0, "wind700_kmh": 60.0,
           "height700_m": 3180.0, "wind500_kmh": 80.0, "height500_m": 5600.0}
    assert s.wind_at(row, 2000.0) == 20.0 and s.wind_at(row, 3080.0) == pytest.approx(40.0) and s.wind_at(row, 9000.0) == 80.0
    assert math.isnan(s.wind_at({**row, "wind500_kmh": None}, 3000.0))


def made_up_rows(n_days=120, seed=1, hourly=1.0):
    """HRRR low by a height-dependent factor: D1 should find it. Every other station sends hourly peaks, read `hourly`
    times higher."""
    rng = np.random.default_rng(seed)
    rows = []
    for st in range(12):
        dz = (st % 4) * 0.2
        reading = s.HOURLY if st % 2 else s.ORDINARY
        for w, winter in enumerate(("2021-22", "2022-23", "2023-24", "2024-25", "2025-26")):
            for d in range(n_days):
                f = float(rng.gamma(4.0, 11.0))
                obs = f * math.exp(0.9 * dz - 0.2 + rng.normal(0, 0.15)) * (hourly if reading == s.HOURLY else 1.0)
                g9, w9 = np.full(9, f), np.full(9, f * 1.2)
                rows.append({"station": f"hads:S{st}", "region": ("A", "B", "C")[st % 3], "kind": ("high", "middle", "low")[st % 3],
                             "reading": reading, "winter": winter, "w": w, "d": d, "date": "", "o": obs > s.LINE,
                             "p": bool(rng.random() < 0.1), "o30": obs > s.LINE30, "p30": False, "obs_gust": obs,
                             "exposure": float(st % 5) / 5, "dz": dz, "f": f, "f3": f * 1.1, "f5": f * 1.2,
                             "d4": s.d4_table(g9, w9)})
    return rows


def test_every_candidate_is_fitted_without_the_region_and_winter_it_scores(monkeypatch):
    rows = made_up_rows(60)
    seen = []
    real = s.fit_one
    monkeypatch.setattr(s, "fit_one", lambda cand, train: (seen.append({(r["region"], r["winter"]) for r in train}), real(cand, train))[1])
    s.left_out("D1", rows)
    keys = {(r["region"], r["winter"]) for r in rows}
    assert len(seen) == len(keys)
    for train in seen:
        assert any(all(t[0] != region and t[1] != winter for t in train) for region, winter in keys)
        assert len({t[0] for t in train}) == 2 and len({t[1] for t in train}) == 4


def test_a_made_up_height_error_is_found_in_three_tables_and_with_and_without_berthoud(monkeypatch):
    monkeypatch.setattr(s, "CANDIDATES", ("D0", "D0R", "D1"))
    monkeypatch.setitem(s.method_cached()["independence"], "draws", 300)
    rows = made_up_rows()
    for r in rows:
        if r["station"] == "hads:S0":
            r["station"] = s.BERTHOUD
    result, fits = s.score_past(rows, lambda x: None)
    assert fits["D0"] == L and fits["D1"]["b"] == pytest.approx(0.9, abs=0.05) and result["candidates_tried"] == 2
    all_, less = result["tables"]["all stations"], result["tables"]["without Berthoud"]
    assert [all_[t]["station_days"] for t in s.TABLES] == [3600, 3600, 7200]
    assert [less[t]["station_days"] for t in s.TABLES] == [3000, 3600, 6600]
    d1 = all_["both"]["candidates"]["D1"]
    assert d1["gain_on_D0R"]["low"] > 0 and "gain_on_D0" not in d1 and d1["by_winter"]["2024-25"]["windy_days"] >= 10
    assert "gain_on_D0" in all_["ordinary"]["candidates"]["D1"] and "gain_on_D0" not in all_["hourly_peak"]["candidates"]["D1"]
    step = result["step_up"]["D1"]
    assert step["gain on D0R with its range above 0"] and step["better in 4 of 5 winters"]
    assert set(result["step_up"]) == {"D0R", "D1"} and any("D1" in line for line in s.table_lines(result))


def test_the_log_shows_the_gains_step_up_reads_by_winter_and_region():
    cell = lambda gain, windy=50: {"gain": gain, "windy_days": windy}
    d1 = {"by_winter": {"2021-22": cell(0.04), "2022-23": cell(None, 0)}, "by_region": {"A": cell(-0.012)}}
    d0r = {"by_winter": {"2021-22": cell(-0.08)}, "by_region": {"B": cell(0.0)}}
    tables = {"ordinary": {"candidates": {"D0R": d0r}}, "both": {"candidates": {"D1": d1}}}
    lines = s.step_input_lines({"tables": {"all stations": tables}}, {"D1": {"b": 0.1 + 0.2}})
    assert 'fit D1: {"b": 0.30000000000000004}' in lines and "fit D2: none" in lines
    assert "D1 by winter, both readings, gain on D0R: 2021-22 +0.040 [50]; 2022-23 none [0]" in lines
    assert "D1 by region, both readings, gain on D0R: A -0.012 [50]" in lines
    assert "D0R by winter, ordinary readings, gain on D0: 2021-22 -0.080 [50]" in lines
    assert "D2 by region, both readings, gain on D0R: none" in lines


def test_fewer_than_four_windy_winters_steps_nothing_up():
    cell = {"windy_days": 50, "gain": 0.1}
    mine = {"by_winter": {w: (cell if i < 3 else {"windy_days": 9, "gain": 0.1}) for i, w in enumerate("abcde")}}
    tables = {t: {"candidates": {"D1": mine}} for t in s.TABLES}
    assert not s.step_up("D1", tables)["better in 4 of 5 winters"]
    mine["by_winter"]["d"] = cell
    assert s.step_up("D1", tables)["better in 4 of 5 winters"]
    mine["by_winter"]["d"] = {"windy_days": 50, "gain": None}
    assert not s.step_up("D1", tables)["better in 4 of 5 winters"]


def test_the_weekly_line_compares_with_d0r():
    m = {"gain_on_D0R": {"low": 0.01, "high": 0.2}, "gain_on_D0": {"low": -0.2, "high": -0.1}}
    assert s.week_line("D1", m) == "better than D0R" and s.week_line("D0R", m) == "worse than D0"


def test_outside_the_fitted_gaps_the_gap_is_held_at_the_nearest_one():
    fit = s.fit_one("D1", made_up_rows(60))
    low, high = fit["dz"]
    row = made_up_rows(1)[0]
    assert s.base("D1", {**row, "dz": high + 1}, fit) == s.base("D1", {**row, "dz": high}, fit)
    assert s.base("D1", {**row, "dz": low - 1}, fit) == s.base("D1", {**row, "dz": low}, fit)


def test_hourly_peaks_reading_higher_leave_the_height_number_as_it_was():
    for cand in ("D1", "D2"):
        a, b = s.fit_one(cand, made_up_rows(60)), s.fit_one(cand, made_up_rows(60, hourly=1.2))
        assert b["b"] == pytest.approx(a["b"]) and b["c"] == pytest.approx(a["c"], abs=1e-9)
        assert b["m"][s.ORDINARY] == pytest.approx(a["m"][s.ORDINARY])
        assert b["m"][s.HOURLY] != pytest.approx(b["m"][s.ORDINARY], rel=0.02)


def test_no_value_is_ever_fitted_across_the_two_kinds_of_reading():
    rows = made_up_rows(60)
    hourly = [r for r in rows if r["reading"] == s.HOURLY]
    calm = [r for r in hourly if not r["o"]] + [r for r in hourly if r["o"]][:s.SHIFT_WINDY - 1]
    train = [r for r in rows if r["reading"] == s.ORDINARY] + calm
    fit = s.fit_one("D0R", train)
    assert list(fit["m"]) == [s.ORDINARY] and math.isnan(s.value("D0R", hourly[0], fit))
    assert fit["m"] == s.fit_one("D0R", [r for r in train if r["reading"] == s.ORDINARY])["m"]
    both = s.fit_one("D0R", rows)["m"]
    assert both[s.ORDINARY] == fit["m"][s.ORDINARY] and set(both) == set(s.KINDS)
    with pytest.raises(c.Stop):
        s.fit_one("D0R", calm)


# ---------------------------------------------------------------- this winter's pairs and step-up (e)
def week_rows(stations, days=40, cands=("D0", "D0R", "D1", "D3-3x3"), reading=None):
    """Recorded rows of the weekly score: every third day windy; D0R calls all of them, D0 none, the others as D0R."""
    out = []
    for st in stations:
        for d in range(days):
            o = d % 3 == 0
            v = 90.0 if o else 10.0
            out.append({"station": st, "region": "Colorado", "kind": "high", "reading": reading or s.ORDINARY,
                        "winter": "2026-27", "w": 0, "d": d, "date": "", "o": o, "p": False, "o30": o, "p30": False,
                        "obs_gust": v, "dz": 0.1, "values": {k: (10.0 if k == "D0" else v) for k in cands}})
    return out


def pairs(rows, cands=("D0", "D0R", "D1", "D3-3x3")):
    values = {k: np.array([math.nan if r["values"].get(k) is None else r["values"][k] for r in rows]) for k in cands}
    return s.paired_tables(rows, values, ranges=False)


def test_a_station_without_d3_stays_in_the_other_tables_and_d3_is_scored_on_its_own_days():
    rows = week_rows(["hads:A", "hads:B"])
    for r in rows:
        if r["station"] == "hads:B":
            r["values"]["D3-3x3"] = None
    got = pairs(rows)["both"]["candidates"]
    assert [(got[k]["stations"], got[k]["station_days"]) for k in ("D0", "D0R", "D1", "D3-3x3")] == \
        [(2, 80), (2, 80), (2, 80), (1, 40)]
    assert got["D3-3x3"]["gain_on_D0R"]["diff"] == 0.0 and got["D3-3x3"]["reference_CSI"] == 1.0
    assert got["D3-3x3"]["windy_days"] == 14 and got["D1"]["windy_days"] == 28
    said = s.d3_lines(rows, {"D3-3x3": {"m": {s.ORDINARY: 1.0}}})
    assert said[0].endswith("at: hads:B") and said[1].startswith("WARNING") and "hads:B" in said[1]
    named = [{**r, "station": "nws:IFF" if r["station"] == "hads:B" else r["station"]} for r in rows]
    assert s.d3_lines(named, {"D3-3x3": {"m": {s.ORDINARY: 1.0}}}) == ["D3-3x3 has no value all season at: nws:IFF"]
    assert s.d3_lines(rows, {"D3-3x3": {"m": {s.HOURLY: 1.0}}}) == ["D3-3x3 has no value all season at: no station"]


def test_a_candidate_that_joins_later_removes_no_earlier_day():
    early = week_rows(["hads:A"], cands=("D0", "D0R", "D1"))
    late = week_rows(["hads:B"])
    got = pairs(early + late)["both"]["candidates"]
    assert got["D1"]["station_days"] == got["D0R"]["station_days"] == 80 and got["D3-3x3"]["station_days"] == 40


def line_of(windy, low, high, cand="D1"):
    return {"windy_days": windy, "gain_on_" + s.against(cand): {"diff": None, "low": low, "high": high}}


def test_e_is_open_under_20_windy_days_or_without_a_range():
    assert s.e_state("D1", line_of(19, -0.3, -0.1)) == "open" == s.e_state("D1", line_of(19, 0.1, 0.3))
    assert s.e_state("D1", line_of(50, None, None)) == "open" == s.e_state("D1", None)
    assert s.week_line("D1", line_of(19, 0.1, 0.3), decides=True) == "better than D0R; (e) open"


def test_e_fails_with_20_windy_days_and_the_high_end_below_0_and_else_holds():
    assert s.e_state("D1", line_of(20, -0.3, -0.001)) == "fails"
    assert s.e_state("D1", line_of(20, -0.3, 0.0)) == "holds" == s.e_state("D0R", line_of(20, -0.1, 0.2, "D0R"))
    assert "(e)" not in s.week_line("D1", line_of(20, -0.3, -0.1))


def test_e_is_read_from_both_kinds_for_d1_and_from_ordinary_readings_for_d0r(monkeypatch):
    monkeypatch.setitem(s.method_cached()["independence"], "draws", 100)
    rows = week_rows(["hads:A"], 90) + week_rows(["hads:B"], 90, reading=s.HOURLY)
    said, block = [], None
    s.report_rows("season so far", rows, said.append, True, decides=True)
    where = {}
    for line in said:
        if "readings," in line:
            block = line.split()[0]
        elif "(e)" in line:
            where.setdefault(line.split(":")[0].strip(), []).append(block)
    assert where == {"D0R": [s.ORDINARY], "D1": ["both"], "D3-3x3": ["both"]}
    for heading, verdict in (("new days", False), ("season so far, BRW", True)):
        quiet = []
        s.report_rows(heading, rows, quiet.append, verdict)
        assert not any("(e)" in x for x in quiet)
    empty = []
    s.report_rows("season so far", [], empty.append, True, decides=True)
    assert "(e) open" in empty[-1]


def test_the_past_winter_line_is_never_a_bare_yes():
    cell = {"windy_days": 50, "gain": 0.1}
    mine = {"45mph": {"CSI": 0.5, "calls_over_events": 1.0}, "30mph": {"CSI": 0.5}, "by_winter": {w: cell for w in "abcde"},
            "by_region": {"A": cell}, "gain_on_D0R": {"low": 0.01}}
    other = {"45mph": {"CSI": 0.4, "calls_over_events": 1.0}, "30mph": {"CSI": 0.4}}
    tables = {t: {"candidates": {"D1": mine, "D0": other, "D0R": other}} for t in s.TABLES}
    step = s.step_up("D1", tables)
    assert step["past_all"] is True and step["this winter (e)"] == "open" and "all" not in step
    lines = s.table_lines({"candidates_tried": 1, "tables": {}, "step_up": {"D1": step}, "readings": []})
    assert "step up D1: yes on past winters; (e), this winter, still open" in lines


# ---------------------------------------------------------------- hourly peaks
def test_each_station_has_one_kind_of_reading_and_the_other_kinds_gusts_are_dropped():
    stations = {"hads:A": OPEN, "iem:B": OPEN}
    at = lambda h: datetime(2026, 1, 10, h, 50, tzinfo=UTC)
    rows = [("hads:A", "iem-hads", "wind_gust_max", at(h), "1h", 40.0, 1.0, "r") for h in (15, 16, 17)]
    rows += [("hads:A", "iem-hads", "wind_gust_max", at(18), "obs", 99.0, 1.0, "r"),
             ("hads:A", "iem-hads", "wind_speed_mean", at(15), "obs", 20.0, 1.0, "r"),
             ("iem:B", "iem-asos", "wind_gust_max", at(15), "obs", 30.0, 1.0, "r"),
             ("iem:B", "iem-asos", "wind_gust_max", at(16), "1h", 99.0, 1.0, "r")]
    models = {"hads:A": "iem-hads", "iem:B": "iem-asos"}
    kinds = s.reading_kinds(rows, stations, models)
    assert kinds == {"hads:A": s.HOURLY, "iem:B": s.ORDINARY}
    reports, n, other, _ = s.open_reports(rows, stations, models, kinds)
    assert [g for _t, _m, g, _d in reports["hads:A"]] == [40.0, 40.0, 40.0]
    assert [g for _t, _m, g, _d in reports["iem:B"]] == [30.0]
    assert n["gust rows of the other kind dropped"] == 2 and other["hads:A"] == {at(18)}


def test_two_readings_of_one_fetch_that_differ_are_missing_and_counted():
    at = lambda m: datetime(2026, 1, 10, 18, m, tzinfo=UTC)
    row = lambda v, m, x, fetched=1.0: ("rwis:A", "iem-rwis", v, at(m), "obs", x, fetched, "r")
    mean, gust, way = "wind_speed_mean", "wind_gust_max", "wind_dir_mean"
    rows = [row(mean, 1, 20.0), row(gust, 1, 30.0), row(gust, 1, 90.0), row(gust, 1, 30.0),   # a gust differs: all of it goes
            row(mean, 2, 20.0), row(way, 2, 10.0), row(way, 2, 90.0),                          # only the direction goes
            row(mean, 3, 20.0), row(mean, 3, 20.0),                                            # the same twice is one reading
            row(mean, 4, 20.0), row(mean, 4, 50.0), row(mean, 4, 25.0, fetched=2.0)]           # a newer fetch settles it
    for order in (rows, rows[::-1]):
        reports, n, _, differ = s.open_reports(order, {"rwis:A": OPEN}, {"rwis:A": "iem-rwis"}, {})
        assert reports["rwis:A"] == [(at(2), 20.0, None, None), (at(3), 20.0, None, None), (at(4), 25.0, None, None)]
        assert differ == {"rwis:A": {at(1)}}
        assert n["reports that differ dropped"] == 1 and n["directions that differ dropped"] == 1


def test_a_station_winter_goes_over_2_percent_and_the_run_stops_over_10_percent_of_them():
    winter = c.Winter("2021-22", date(2021, 11, 1), 40, "fit")
    lift = [datetime(2021, 11, 1, 16, tzinfo=UTC) + timedelta(days=d, hours=h) for d in range(40) for h in range(7)]
    reports = lambda gone: [(t, 10.0, 20.0, None) for t in lift[gone:]]
    too_many = lambda gone: s.too_many_differ(reports(gone), set(lift[:gone]), "America/Denver", winter)
    assert not too_many(0) and not too_many(5) and too_many(6)   # of 280
    night = {t + timedelta(hours=10) for t in lift}
    assert not s.too_many_differ(reports(0), night, "America/Denver", winter)
    n, said = {"reports that differ dropped": 6, "directions that differ dropped": 0}, []
    s.say_differ(said.append, n, {"rwis:A": set(lift[:6])}, ["rwis:A 2021-22"], 10)
    assert "6 reports at 1 stations" in said[0] and "rwis:A 6" in said[0]
    with pytest.raises(c.Stop, match="2 of 10 station-winters"):
        s.say_differ(said.append, n, {}, ["a", "b"], 10)


def test_a_station_winter_with_every_report_differing_is_still_asked():
    winter = c.Winter("2021-22", date(2021, 11, 1), 40, "fit")
    gone = {datetime(2021, 11, 1, 16, tzinfo=UTC) + timedelta(days=d) for d in range(10)}
    pool = {"a": {"zone": "America/Denver"}, "b": {"zone": "America/Denver"}}
    assert s.winters_asked(pool, {"a": [], "b": []}, {"a": gone, "b": set()}, [winter]) == [("a", winter)]


def test_two_forecast_rows_of_one_fetch_that_differ_are_a_missing_hour_and_many_stop_the_run():
    t0 = datetime(2026, 1, 1, 18, tzinfo=UTC)
    row = lambda i, **kw: {"station_id": "nws:ZZZ", "model": "hrrr", "issued_at": t0 + timedelta(days=i), "fetched_at": t0,
                           "valid_end": t0 + timedelta(days=i, hours=20), "gust_kmh": 1.0, "wind80_kmh": 2.0, **kw}
    rows = [row(i) for i in range(100)]
    index, _, gone = s.forecast_index(rows + [row(3), row(5, wind80_kmh=9.0)], {"nws:ZZZ": OPEN})
    assert gone == 1 and len(index) == 99 and not any(k[2] == t0 + timedelta(days=5) for k in index)
    newer = row(5, gust_kmh=3.0, fetched_at=t0 + timedelta(days=9))
    index, _, gone = s.forecast_index(rows + [row(5, gust_kmh=9.0), newer], {"nws:ZZZ": OPEN})
    assert gone == 0 and len(index) == 100
    with pytest.raises(c.Stop, match="2 of 100 station-runs"):
        s.forecast_index(rows + [row(5, gust_kmh=9.0), row(6, gust_kmh=9.0)], {"nws:ZZZ": OPEN})


def test_an_hourly_report_ending_0850_is_dropped_and_one_ending_0900_kept():
    at = lambda h, m: datetime(2026, 1, 10, h + 7, m, tzinfo=UTC)   # America/Denver
    got = s.hourly_reports([(at(8, 50), 10.0, 20.0, None), (at(9, 0), 10.0, 20.0, None)], "America/Denver")
    assert [t for t, *_ in got] == [at(9, 0)]


def peak_days(gust_at=None, calm_hours=()):
    """Three days of hourly peaks ending at ten to the hour, 08:50 to 15:50 and 16:00 local."""
    out = []
    for d in (1, 2, 3):
        for h in range(9, 17):
            t = datetime(2021, 11, d, h, 0 if h == 16 else 50, tzinfo=s.ZoneInfo("America/Denver")).astimezone(UTC)
            if (d, h) in calm_hours:
                out.append((t, 0.0, None, None))
            else:
                out.append((t, 15.0 + h % 3, 80.0 if (d, h) == gust_at else 30.0 + h % 2, 180.0))
    return out


def test_one_hourly_peak_of_80_makes_a_windy_day():
    winter = c.Winter("2021-22", date(2021, 11, 1), 3, "fit")
    got = s.day_truth("hads:x", OPEN, peak_days(gust_at=(2, 11)), winter, s.HOURLY)
    assert list(got["truth"][c.PRE_DAYS:]) == [c.NO_EVENT, c.EVENT, c.NO_EVENT]


def test_a_mean_of_zero_with_no_gust_is_calm_and_ice_after_three_hours():
    winter = c.Winter("2021-22", date(2021, 11, 1), 3, "fit")
    one = peak_days(calm_hours={(2, 11)})
    assert [g for _t, m, g, _d in s.hourly_reports(one, "America/Denver") if m == 0.0] == [0.0]
    got = s.day_truth("hads:x", OPEN, one, winter, s.HOURLY)
    assert got["truth"][c.PRE_DAYS + 1] == c.NO_EVENT
    long = peak_days(calm_hours={(2, h) for h in range(9, 17)})
    assert s.day_truth("hads:x", OPEN, long, winter, s.HOURLY)["truth"][c.PRE_DAYS + 1] == c.MISSING
    t = one[10][0]
    assert s.hourly_reports([(t, 0.0, None, None)], "America/Denver", {t})[0][2] is None   # a gust of the other kind


def test_readings_to_station_days_uses_the_feed_rule_for_non_airports():
    winter = c.Winter("2021-22", date(2021, 11, 1), 3, "fit")
    at = lambda day, hour: datetime(2021, 11, day, hour, 30, tzinfo=UTC)
    reports = [(at(d, h), 15.0 + h % 3, 30.0 + h % 2, 180.0) for d in (1, 2, 3) for h in range(15, 23)] + [(at(1, 1), 10.0, None, None)]
    reports = sorted(reports)
    got = s.day_truth("hads:x", OPEN, reports, winter)
    assert got["usable"] and list(got["truth"][c.PRE_DAYS:]) == [0, 0, 0]


def test_the_weekly_score_counts_a_day_once_and_refuses_a_locked_or_silent_feed(tmp_path, monkeypatch):
    stations = {"hads:ZZZ": meta(44.0, -100.0, pool="past"), "nws:HDP": meta(LOCKED["lat"], LOCKED["lon"], pool="this_winter")}
    now = datetime(2027, 1, 10, tzinfo=UTC)
    store = p.DevStore(str(tmp_path / "b"))
    fit_record(store)
    asked = []

    def obs(store_, work, winters, models, hashes):
        asked.append(set(models))
        return [("nws:ZZZ", "nws", v, datetime(2026, 12, 20, tzinfo=UTC) + timedelta(hours=h), "obs", val + h % 3, 1.0, "r")
                for h in range(24 * 20) for v, val in (("wind_speed_mean", 20.0), ("wind_gust_max", 30.0))]

    def fc(store_, work, ids, hashes, months=None):
        assert ids == ["hads:ZZZ"]
        out = []
        for d in range(1, 20):
            run = datetime(2026, 12, 20, 18, tzinfo=UTC) + timedelta(days=d)
            for h in p.HOURS["hrrr"]:
                out.append({"station_id": "hads:ZZZ", "model": "hrrr", "issued_at": run, "valid_end": run + timedelta(hours=h),
                            "fetched_at": run, "gust_kmh": 40.0, "gust_3x3_max_kmh": 45.0, "gust_5x5_max_kmh": 50.0,
                            "model_ground_m": 2900.0, "wind80_kmh": None})
        return out

    monkeypatch.setattr(s, "read_obs", obs)
    monkeypatch.setattr(s, "read_forecasts", fc)
    said = []
    s.run_week(store, tmp_path / "w", said.append, stations, now, "a")
    s.run_week(store, tmp_path / "w", said.append, stations, now, "b")
    assert asked == [{"nws:ZZZ"}, {"nws:ZZZ"}]   # the locked station is never asked for
    assert any("16 new station-days" in x for x in said) and any(" 0 new station-days" in x for x in said)
    assert not (tmp_path / "b/wind/dev/week/b").exists()
    heads = [x.split(",")[0] for x in said if x.startswith(("new days", "season so far"))]
    assert heads[:4] == ["new days", "new days", "season so far", "season so far"]
    monkeypatch.setattr(s, "read_obs", lambda *a: [])
    with pytest.raises(c.Refused, match="under half"):
        s.run_week(store, tmp_path / "w", said.append, stations, now, "c")


def week_setup(tmp_path, monkeypatch, station, gust, hrrr_days, mean=20.0):
    """Readings every hour from 20 December to 8 January; HRRR runs only for the lift days in hrrr_days."""
    store = p.DevStore(str(tmp_path / "b"))
    fit_record(store)
    nws = "nws:" + station.split(":")[1]

    def obs(store_, work, winters, models, hashes):
        out = []
        for h in range(24 * 20):
            t = datetime(2026, 12, 20, tzinfo=UTC) + timedelta(hours=h)
            out.append((nws, "nws", "wind_speed_mean", t, "obs", mean + h % 3, 1.0, "r"))
            if gust is not None:
                out.append((nws, "nws", "wind_gust_max", t, "obs", gust + h % 3, 1.0, "r"))
        return out

    def fc(store_, work, ids, hashes, months=None):
        out = []
        for day in hrrr_days:
            run = datetime(day.year, day.month, day.day, 18, tzinfo=UTC) - timedelta(days=1)
            for h in p.HOURS["hrrr"]:
                out.append({"model": "hrrr", "station_id": station, "issued_at": run, "valid_end": run + timedelta(hours=h),
                            "fetched_at": run, "gust_kmh": 40.0, "gust_3x3_max_kmh": 45.0, "gust_5x5_max_kmh": 50.0,
                            "model_ground_m": 2900.0, "wind80_kmh": None})
        return out

    monkeypatch.setattr(s, "read_obs", obs)
    monkeypatch.setattr(s, "read_forecasts", fc)
    return store


def test_a_day_without_its_hrrr_value_is_not_recorded_and_is_scored_when_it_arrives(tmp_path, monkeypatch):
    stations, now = {"hads:ZZZ": OPEN}, datetime(2027, 1, 10, tzinfo=UTC)
    early = [date(2026, 12, 24) + timedelta(days=i) for i in range(10)]
    store = week_setup(tmp_path, monkeypatch, "hads:ZZZ", 30.0, early)
    said = []
    s.run_week(store, tmp_path / "w", said.append, stations, now, "a")
    assert any("10 new station-days" in x for x in said) and any("6 station-days have readings" in x for x in said)
    week_setup(tmp_path / "again", monkeypatch, "hads:ZZZ", 30.0, [date(2026, 12, 24) + timedelta(days=i) for i in range(16)])
    s.run_week(store, tmp_path / "w", said.append, stations, now, "b")
    assert any("6 new station-days" in x for x in said)


def test_the_week_goes_on_past_a_reading_that_differs_and_stops_unwritten_when_many_do(tmp_path, monkeypatch):
    days = [date(2026, 12, 24) + timedelta(days=i) for i in range(16)]
    store = week_setup(tmp_path, monkeypatch, "hads:ZZZ", 30.0, days)
    plain, now, said = s.read_obs, datetime(2027, 1, 10, tzinfo=UTC), []
    twice = lambda n: lambda *a: (lambda rows: rows + [(*r[:5], r[5] + 50, *r[6:]) for r in rows[-n:]])(plain(*a))
    monkeypatch.setattr(s, "read_obs", twice(400))
    with pytest.raises(c.Stop, match="1 of 1 station-winters"):
        s.run_week(store, tmp_path / "w", said.append, {"hads:ZZZ": OPEN}, now, "a")
    assert not (tmp_path / "b/wind/dev/week").exists()
    monkeypatch.setattr(s, "read_obs", twice(2))
    s.run_week(store, tmp_path / "w", said.append, {"hads:ZZZ": OPEN}, now, "b")
    assert any("1 reports at 1 stations" in x for x in said) and any("16 new station-days" in x for x in said)


def test_a_week_with_no_hrrr_at_all_writes_nothing(tmp_path, monkeypatch):
    store = week_setup(tmp_path, monkeypatch, "hads:ZZZ", 30.0, [])
    with pytest.raises(c.Refused, match="no HRRR forecast"):
        s.run_week(store, tmp_path / "w", lambda x: None, {"hads:ZZZ": OPEN}, datetime(2027, 1, 10, tzinfo=UTC), "a")
    assert not (tmp_path / "b/wind/dev/week").exists()


def test_a_kind_of_reading_with_no_counted_day_is_red_after_the_rest_is_recorded_and_says_why(tmp_path, monkeypatch):
    """Hourly reports at ten past with no gust, mean under the line: the feed rule drops them all (dev-track.json), so no
    day is known. The ordinary station still counts and is recorded; the run then fails and prints counts only."""
    days = [date(2026, 12, 24) + timedelta(days=i) for i in range(16)]
    store = week_setup(tmp_path, monkeypatch, "hads:ZZZ", 30.0, days)
    monkeypatch.setattr(s, "latest_fit", lambda *a: ("x", {"fits": {"D0": {"m": {k: s.LOCKED_M for k in s.KINDS}}},
                                                       "reading_kinds": {"hads:ZZZ": s.HOURLY}}))
    one, forecasts = s.read_obs, s.read_forecasts

    def obs(*a):
        good = [("nws:YYY", *r[1:]) for r in one(*a)]
        silent = [("nws:ZZZ", *r[1:3], r[3] + timedelta(minutes=10), *r[4:]) for r in one(*a) if r[2] == "wind_speed_mean"]
        return good + silent

    monkeypatch.setattr(s, "read_obs", obs)
    monkeypatch.setattr(s, "read_forecasts", lambda *a: forecasts(*a) + [{**r, "station_id": "iem:YYY"} for r in forecasts(*a)])
    said = []
    with pytest.raises(c.Refused, match="no counted station-day at all for hourly_peak .1 open stations"):
        s.run_week(store, tmp_path / "w", said.append, {"hads:ZZZ": OPEN, "iem:YYY": OPEN}, datetime(2027, 1, 10, tzinfo=UTC), "a")
    assert (tmp_path / "b/wind/dev/week/a/rows.json").exists()
    assert any(x.startswith("season so far, open stations: 16 station-days") for x in said)
    line = next(x for x in said if x.startswith("  hads:ZZZ"))
    assert "known days 0 of 16" in line and "with a gust 0;" in line and "reporting 16, with a gust 0" in line


def test_an_airport_keeps_the_past_tests_truth_rule_on_this_winters_feed(tmp_path, monkeypatch):
    """A gust in one report in five: the airport rule reads the calm no-gust reports as calm; the summit feed rule drops
    them. An airport with no gust at all fails the gust share."""
    winter = c.Winter("x", date(2026, 12, 24), 3, "fit")
    at = lambda d, h: datetime(2026, 12, d, h, 30, tzinfo=UTC)
    reports = [(at(d, h), 15.0 + h % 3, 30.0 + h % 2 if h % 5 == 0 else None, 180.0) for d in (23, 24, 25, 26) for h in range(15, 23)]
    airport, summit = s.day_truth("iem:ZZZ", OPEN, reports, winter), s.day_truth("hads:ZZZ", OPEN, reports, winter)
    assert airport["usable"] and list(airport["truth"][c.PRE_DAYS:]) == [0, 0, 0]
    assert not summit["usable"]
    days = [date(2026, 12, 24) + timedelta(days=i) for i in range(16)]
    store = week_setup(tmp_path, monkeypatch, "iem:ZZZ", None, days)
    said = []
    with pytest.raises(c.Refused, match="no counted station-day at all for ordinary .1 open stations"):
        s.run_week(store, tmp_path / "w", said.append, {"iem:ZZZ": OPEN}, datetime(2027, 1, 10, tzinfo=UTC), "a")
    assert any("not counted so far" in x and "iem:ZZZ" in x for x in said)
    assert any(x.startswith("season so far, open stations: 0 station-days") for x in said)


def test_a_partial_pull_is_refused_per_winter_and_a_source_gap_is_not_a_partial_pull(tmp_path):
    store, work, said = p.DevStore(str(tmp_path / "b")), tmp_path / "w", []
    work.mkdir()
    winter = c.Winter("2022-23", date(2022, 11, 1), 5, "fit")
    runs, stations = s.fc_runs("hrrr", winter), {"nws:ZZZ": OPEN}

    class Gone(Fake):
        def urls(self, model, cycle):
            return {} if cycle == runs[1] else super().urls(model, cycle)

    assert p.pull(store, work, "hrrr", runs[:3], stations, said.append, source=Gone()) == 0
    with pytest.raises(c.Refused, match="not complete: hrrr 2022-23 .2 runs"):
        s.pull_coverage(store, work, ["nws:ZZZ"], [winter], said.append)
    assert p.pull(store, work, "hrrr", runs, stations, said.append, source=Gone()) == 0
    s.pull_coverage(store, work, ["nws:ZZZ"], [winter], said.append)
    assert said[-1] == "forecast coverage hrrr 2022-23: 4 of 5 runs held, 1 with no file at the source, 0 not pulled"
    assert p.pull(store, work, "hrrr", runs, stations, said.append, source=Gone()) == 0   # a re-dispatch stays green


def test_the_runs_a_winter_needs_are_the_runs_the_pull_takes():
    for w in s.past_winters():
        assert s.fc_runs("hrrr", w) == p.winter_runs("hrrr", w.name)


def test_past_score_reads_the_pulls_own_files_and_the_archives_readings_then_skips_when_unchanged(tmp_path, monkeypatch):
    """Through the real readers: the pull's parquet, wind-obs parquet in the archive's columns, both in a folder."""
    import duckdb
    monkeypatch.setattr(s, "CANDIDATES", ("D0", "D0R", "D3-3x3"))
    monkeypatch.setitem(s.method_cached()["independence"], "draws", 100)
    monkeypatch.setattr(s, "past_winters", lambda: [c.Winter(f"202{i}-2{i + 1}", date(2020 + i, 11, 1), 20, "fit") for i in (1, 2)])
    stations = {f"hads:S{i}": meta(44.0, -100.0 + i / 10, region="AB"[i % 2]) for i in range(4)}
    store, work = p.DevStore(str(tmp_path / "b")), tmp_path / "w"
    work.mkdir()
    runs = [datetime(y, 10, 31, 18, tzinfo=UTC) + timedelta(days=d) for y in (2021, 2022) for d in range(20)]
    assert p.pull(store, work, "hrrr", runs, stations, lambda x: None, source=Fake()) == 0
    for y in (2021, 2022):
        folder = tmp_path / f"b/archive/source=wind-obs/month={y}-11"
        folder.mkdir(parents=True)
        duckdb.connect().execute(f"""COPY (
            SELECT * FROM (SELECT 'wind-obs' AS source, 'observation' AS kind, 'iem-hads' AS model, 'hads:S' || st AS station_id, v AS variable,
                   make_timestamptz({y}, 11, 1, 0, 30, 0, 'UTC') + to_hours(h) AS valid_end, 'obs' AS period_label,
                   CASE WHEN v = 'wind_speed_mean' THEN 20.0 + h % 3 ELSE CASE WHEN (h // 24) % 4 <> 0 THEN 90.0 ELSE 30.0 END + h % 2 END AS value,
                   make_timestamptz(2026, 1, 1, 0, 0, 0, 'UTC') AS fetched_at, 'r' AS run_id
            FROM range(4) a(st), range(480) b(h), (VALUES ('wind_speed_mean'), ('wind_gust_max')) t(v)) x
            UNION ALL SELECT 'wind-obs', 'observation', 'iem-hads', 'hads:S1', 'wind_gust_max', make_timestamptz({y}, 11, 3, 18, 30, 0, 'UTC'),
                   'obs', 12.0, make_timestamptz(2026, 1, 1, 0, 0, 0, 'UTC'), 'r'   -- the same minute twice, another value
        ) TO '{folder}/x.parquet' (FORMAT parquet)""")
    said = []
    result = s.run_past(store, work, said.append, stations, "20270101T000000Z")
    d0 = result["tables"]["all stations"]["ordinary"]["candidates"]["D0"]
    assert d0["station_days"] > 100 and d0["windy_days"] > 0 and any("stations; 0 station-winters" in x for x in said)
    assert any("2 reports at 1 stations dropped as missing (hads:S1 2)" in x for x in said)
    record = s.latest_fit(store, work)[1]
    assert record["fits"]["D0"] == L and record["reading_kinds"] == {sid: s.ORDINARY for sid in stations}
    for cand in s.CANDIDATES:   # the log carries the fitted numbers exactly as fit.json does
        line = next(x for x in said if x.startswith(f"fit {cand}: "))
        text = line.split(": ", 1)[1]
        assert (None if text == "none" else json.loads(text)) == record["fits"].get(cand)
    assert "D0" in record["fits"]
    assert sum(x.startswith("D0R by ") for x in said) == 2 and not any(x.startswith("D0 by ") for x in said)
    assert s.run_past(store, work, said.append, stations, "20270108T000000Z") is None and "skipped" in said[-1]


# ---------------------------------------------------------------- stations read from Iowa this winter
def test_the_listed_stations_are_past_pool_allowed_and_all_open(monkeypatch):
    held, listed, now = p.stations(), p.source_this_winter(), datetime(2027, 1, 1, tzinfo=UTC)
    assert sum(m == "iem-hads" for m in listed.values()) == 21 and [s for s, m in listed.items() if m == "iem-rwis"] == ["rwis:UTMON"]
    assert all(held[s]["pool"] == "past" and g.allowed(s, held[s]["lat"], held[s]["lon"], now) for s in listed)
    assert set(listed) <= set(p.open_stations(held, now)) and "hads:AFRC1" in p.open_stations(held, now)
    monkeypatch.setattr(p, "source_this_winter", lambda: {})
    assert "hads:AFRC1" not in p.open_stations(held, now)


def iowa_week(tmp_path, monkeypatch, relay_gust, iowa_rows, listed=("hads:ZZZ",), fire_kind=s.HOURLY):
    """One listed station and one ordinary one. The relay sends both a mean every hour; the listed one's Iowa rows are
    iowa_rows(time) -> [(variable, value)] at the same times."""
    days = [date(2026, 12, 24) + timedelta(days=i) for i in range(16)]
    store = week_setup(tmp_path, monkeypatch, "hads:ZZZ", 30.0, days)
    monkeypatch.setattr(p, "source_this_winter", lambda: {x: "iem-hads" for x in listed})
    monkeypatch.setattr(s, "latest_fit", lambda *a: ("x", {"fits": {"D0": L}, "reading_kinds": {"hads:ZZZ": fire_kind}}))
    nws, forecasts = s.read_obs, s.read_forecasts

    def obs(*a):
        rows = [("nws:YYY", *r[1:]) for r in nws(*a)]
        return rows + [("nws:ZZZ", *r[1:]) for r in nws(*a) if relay_gust or r[2] != "wind_gust_max"]

    def dev(store_, work, ids, hashes):
        assert ids == ["hads:ZZZ"]
        times = sorted({r[3] for r in nws(store_, work, None, None, hashes)})
        return [("hads:ZZZ", "iem-hads", v, t, "1h" if v == "wind_gust_max" else "obs", x, 2.0, "i")
                for t in times for v, x in iowa_rows(t)]

    monkeypatch.setattr(s, "read_obs", obs)
    monkeypatch.setattr(s, "read_dev_obs", dev)
    monkeypatch.setattr(s, "read_forecasts", lambda *a: forecasts(*a) + [{**r, "station_id": "iem:YYY"} for r in forecasts(*a)])
    return store


BOTH = {"hads:ZZZ": OPEN, "iem:YYY": OPEN}
WHEN = datetime(2027, 1, 10, tzinfo=UTC)


def recorded(tmp_path, stamp):
    return json.loads((tmp_path / f"b/wind/dev/week/{stamp}/rows.json").read_text())


def test_relay_rows_of_a_listed_station_are_ignored_even_when_iowa_is_silent(tmp_path, monkeypatch):
    store = iowa_week(tmp_path, monkeypatch, True, lambda t: [])
    said = []
    with pytest.raises(c.Refused, match="no counted station-day at all for hourly_peak"):
        s.run_week(store, tmp_path / "w", said.append, BOTH, WHEN, "a")
    assert {r["station"] for r in recorded(tmp_path, "a")} == {"iem:YYY"}
    assert {r["source"] for r in recorded(tmp_path, "a")} == {"nws"}
    assert any("no report from Iowa" in x and x.endswith("hads:ZZZ") for x in said)


def test_a_listed_station_is_scored_from_iowa_and_the_compare_prints_counts(tmp_path, monkeypatch):
    store = iowa_week(tmp_path, monkeypatch, False, lambda t: [("wind_speed_mean", 20.0 + t.hour % 3),
                                                              ("wind_gust_max", 90.0 if t.hour == 18 else 30.0 + t.hour % 2)])
    said = []
    s.run_week(store, tmp_path / "w", said.append, BOTH, WHEN, "a")
    mine = [r for r in recorded(tmp_path, "a") if r["station"] == "hads:ZZZ"]
    assert len(mine) == 16 and {(r["source"], r["reading"], r["o"]) for r in mine} == {("iem-hads", s.HOURLY, True)}
    assert any(x.startswith("  over 45 mph: 20 reports, relay lacks the gust in 20; both have it in 0") for x in said)
    assert any(x == "fire-weather stations passing the 70% rule: 1 of 1" for x in said)
    assert not any("WARNING: under" in x for x in said)


def test_no_iowa_day_is_recorded_or_scored_until_enough_fire_weather_stations_pass(tmp_path, monkeypatch):
    """The listed station passes but two are needed: only the relay's station is recorded, and the run is red. The next run,
    with enough, records every held-back day; after that a shortfall holds nothing back."""
    store = iowa_week(tmp_path, monkeypatch, False, lambda t: [("wind_speed_mean", 20.0 + t.hour % 3), ("wind_gust_max", 90.0)])
    real, said = s.too_few_fire, []
    monkeypatch.setattr(s, "too_few_fire", lambda source, usable, old: real({**source, "hads:Q": "iem-hads"}, usable, old))
    with pytest.raises(c.Refused, match="no counted station-day at all for hourly_peak"):
        s.run_week(store, tmp_path / "w", said.append, BOTH, WHEN, "a")
    assert {r["station"] for r in recorded(tmp_path, "a")} == {"iem:YYY"}
    assert any(x.startswith("HELD BACK") and " 16 station-days" in x for x in said)
    assert any(x.startswith("season so far, open stations: 16 station-days") for x in said)
    assert any(x.startswith("  hads:ZZZ: ") for x in said)   # the counts are still printed
    monkeypatch.setattr(s, "too_few_fire", real)
    s.run_week(store, tmp_path / "w", said.append, BOTH, WHEN, "b")
    assert [r["station"] for r in recorded(tmp_path, "b")] == ["hads:ZZZ"] * 16
    source = {f"hads:{i}": "iem-hads" for i in range(21)} | {"rwis:U": "iem-rwis"}
    some = lambda n: {f"hads:{i}" for i in range(n)} | {"rwis:U"}
    assert real(source, some(13), []) and not real(source, some(14), [])
    assert real(source, some(13), [{"station": "iem:YYY"}]) and not real(source, some(13), [{"station": "hads:3"}])


def test_a_recorded_day_without_its_iowa_source_is_set_aside_and_does_not_block_the_day(tmp_path, monkeypatch):
    store = iowa_week(tmp_path, monkeypatch, True, lambda t: [("wind_speed_mean", 20.0 + t.hour % 3),
                                                             ("wind_gust_max", 30.0 + t.hour % 2)])
    old = {"station": "hads:ZZZ", "date": "2026-12-24", "region": "Colorado", "kind": "high", "reading": s.HOURLY,
           "winter": "2026-27", "w": 0, "d": 0, "o": True, "p": False, "o30": True, "p30": False, "obs_gust": 99.0, "dz": 0.1,
           "values": {"D0": 99.0}}
    s.put_json(store, "wind/dev/week/0/rows.json", [old, {**old, "station": "iem:YYY", "d": 1, "date": "2026-12-25"}])
    said = []
    s.run_week(store, tmp_path / "w", said.append, BOTH, WHEN, "a")
    assert any(x.startswith("set aside: 1 recorded station-days") for x in said)
    new = {(r["station"], r["date"]): r for r in recorded(tmp_path, "a")}
    assert new[("hads:ZZZ", "2026-12-24")]["source"] == "iem-hads" and new[("hads:ZZZ", "2026-12-24")]["o"] is False
    assert ("iem:YYY", "2026-12-25") not in new   # an unlisted station's record without a source stays done
    assert any(x.startswith("season so far, open stations: 32 station-days") for x in said)


def test_a_mean_of_zero_without_a_gust_is_calm_from_iowa_and_missing_from_the_relay():
    winter = c.Winter("x", date(2021, 11, 1), 3, "fit")
    calm = peak_days(calm_hours={(2, 10), (2, 12)})
    calm = [(t, m, None if t.astimezone(s.ZoneInfo("America/Denver")).hour == 14 else gu, d) for t, m, gu, d in calm]
    day2 = lambda iowa: s.day_truth("hads:x", OPEN, calm, winter, s.HOURLY, iowa=iowa)["truth"][c.PRE_DAYS + 1]
    assert day2(True) == c.NO_EVENT and day2(False) == c.MISSING
    assert [g for _t, m, g, _d in s.hourly_reports(calm, "America/Denver", iowa=False) if m == 0.0] == [None, None]


def test_a_calm_report_without_a_gust_is_not_counted_as_a_gust():
    winter = c.Winter("x", date(2021, 11, 1), 3, "fit")
    calm = peak_days(calm_hours={(d, h) for d in (1, 2, 3) for h in range(9, 17)})
    truth = s.day_truth("hads:x", OPEN, calm, winter, s.HOURLY)
    line = s.uncounted_line("hads:x", OPEN, calm, winter, s.HOURLY, truth, False)
    assert "with a gust 0;" in line and line.endswith("reporting 3, with a gust 0")


def test_a_kind_whose_only_rows_are_at_a_station_not_counted_is_red():
    rows, said = [{"station": "hads:A", "reading": s.HOURLY}], []
    s.check_kinds({"hads:A": s.HOURLY}, rows, {"hads:A"}, said.append)
    assert said == []
    with pytest.raises(c.Refused, match="no counted station-day at all for hourly_peak"):
        s.check_kinds({"hads:A": s.HOURLY}, rows, set(), said.append)


def test_a_locked_station_in_the_list_stops_the_week_before_anything_is_read(tmp_path, monkeypatch):
    monkeypatch.setattr(p, "source_this_winter", lambda: {"hads:HDP": "iem-hads"})
    monkeypatch.setattr(s, "read_obs", lambda *a: pytest.fail("read"))
    stations = {"hads:HDP": meta(LOCKED["lat"], LOCKED["lon"])}
    with pytest.raises(c.Stop, match="the guard refuses: hads:HDP"):
        s.run_week(p.DevStore(str(tmp_path / "b")), tmp_path / "w", lambda x: None, stations, WHEN, "a")


def test_rows_fetched_from_iowa_are_read_back_from_wind_dev_obs(tmp_path):
    import gzip
    import to_parquet
    rows = tmp_path / "rows"
    rows.mkdir()
    row = {"source": "wind-obs", "kind": "observation", "station_id": "hads:AFRC1", "model": "iem-hads", "variable": "wind_gust_max",
           "valid_end": "2026-12-24T18:00:00Z", "period_label": "1h", "value": 40.0, "fetched_at": "2026-12-30T00:00:00Z", "run_id": "r"}
    with gzip.open(rows / "wind-obs.ndjson.gz", "wt") as f:
        f.write(json.dumps(row) + "\n")
    to_parquet.main(str(rows), str(tmp_path / "pq"), "r-hads-AFRC1", "2026-12")
    store = p.DevStore(str(tmp_path / "b"))
    made = next((tmp_path / "pq").rglob("*.parquet"))
    store.put_new("wind/dev/obs/month=2026-12/r-hads-AFRC1.parquet", made)
    got = s.read_dev_obs(store, tmp_path / "w", ["hads:AFRC1"], {})
    assert got == [("hads:AFRC1", "iem-hads", "wind_gust_max", datetime(2026, 12, 24, 18, tzinfo=UTC), "1h", 40.0,
                    datetime(2026, 12, 30, tzinfo=UTC).timestamp(), "r")]
    s.put_json(store, "wind/dev/obs/done/1-hads-AFRC1.json", {"station_id": "hads:AFRC1", "column": "UPHRGZ"})
    assert s.fetch_columns(store, tmp_path / "w") == {"hads:AFRC1": "UPHRGZ"}
