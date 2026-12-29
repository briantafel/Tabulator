"""Tests for the ensemble-row hindcast. python3 -m pytest -q scripts/ensrow"""
import json
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import duckdb
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import hindcast as h  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SLR = {"a": 11.5, "b": -0.36, "clamp": [5, 25], "median_observed_slr": 13.1, "region_of": {"palisades": "S", "alta": "R"},
       "regions": {"S": {"a": 11.0, "b": -0.5, "promoted": True}, "R": {"a": 12, "b": -0.3, "promoted": False}}}


def node(js):
    return json.loads(subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, check=True, cwd=ROOT).stdout)


def test_truth_matches_the_app():
    rng = np.random.default_rng(3)
    cases = []
    for _ in range(300):
        def day():
            x = {"swe": round(float(rng.uniform(100, 130)) / 2.54) * 2.54, "snow_depth": float(rng.integers(50, 60)), "precip_accum": float(rng.uniform(200, 215)),
                 "temp_max": float(rng.uniform(-20, 8)), "temp_min": float(rng.uniform(-30, -1))}
            return {k: v for k, v in x.items() if rng.random() > 0.12}
        cases.append((day(), day()))
    ren = {"swe": "sweMm", "snow_depth": "depthCm", "precip_accum": "precipMm", "temp_max": "tmaxC", "temp_min": "tminC"}
    js = [[{ren[k]: v for k, v in x.items()} for x in c] for c in cases]
    flat = {k: v for k, v in SLR.items() if k not in ("region_of", "regions")}
    app = node(f"import {{dayNewSnowCm}} from './scripts/season/season.js'; console.log(JSON.stringify({json.dumps(js)}.map(([a,b]) => dayNewSnowCm(a,b,{json.dumps(flat)}))))")
    ours = [h.day_new_snow(a, b, h.slr_line(SLR, "alta"), 13.1)[0] for a, b in cases]
    assert any(x for x in app) and any(x is None for x in app)
    for a, o in zip(app, ours):
        assert (a is None and o is None) or a == pytest.approx(o)


def test_own_ratio_line_and_sensor_fault():
    a, b = {"swe": 100.0}, {"swe": 110.0, "temp_max": -2.0, "temp_min": -6.0}
    assert h.day_new_snow(a, b, h.slr_line(SLR, "palisades"), 13)[0] == pytest.approx(10 * 13.0 / 10)
    assert h.day_new_snow(a, {**b, "swe": 251.0}, h.slr_line(SLR, "alta"), 13)[0] is None


def test_odds_match_the_app():
    rng = np.random.default_rng(5)
    D = date(2026, 12, 1)
    dates = [(D + timedelta(5 + i)).isoformat() for i in range(6)]
    mem = {r: np.round(rng.gamma(1.0, 5.5, (51, 6)), 1).tolist() for r in h.REGIONS["Wasatch"][:4]}
    p = {"generatedAt": "2026-12-01T09:40:00Z", "resorts": {r: {"days": [{"date": d, "snow": {}, "snowSlr": {}} for d in dates], "members": {"ecmwf_ifs025": m}, "membersSlr": {"ecmwf_ifs025": m}}
                                                              for r, m in mem.items()}}
    out = {}
    h.add_issue(out, p)
    h.add_issue(out, {**p, "generatedAt": "2026-12-01T17:00:00Z", "resorts": {}})  # a later build of the same day changes nothing
    truth = {r: {D + timedelta(5 + i): (6.0, 5.0) for i in range(6)} for r in mem}
    rt = {date(y, 12, 1) + timedelta(i): 40.0 * (i % 2) for y in (2020, 2021, 2022) for i in range(20)}
    rows = h.score_rows(out, 51, truth, list(mem), 0, 30.0, 5, rt, 3, dict(min_windows=20))
    assert len(rows) == 1 and rows[0]["o"] == 1 and rows[0]["obs"] == pytest.approx(36) and rows[0]["c"] == pytest.approx(0.5)
    feed = [{"projMembers": {"dates": dates, "models": {"ecmwf_ifs025": m}}} for m in mem.values()]
    app = node(f"import {{ensembleRow}} from './src/lib/lookahead.js'; console.log(JSON.stringify(ensembleRow({json.dumps(feed)}, true)))")
    assert 0.05 < rows[0]["p"] < 0.95
    assert app["segs"][0]["t"] == f"{int(rows[0]['p'] * 10 + 0.5)} in 10"


def test_missing_is_dropped_never_zero():
    D = date(2025, 12, 1)
    truth = {r: {D + timedelta(5 + i): (6.0, 5.0) for i in range(6)} for r in "abcd"}
    mem = {i: (10.0, 8.0) for i in range(10)}
    tab = {D: {r: dict(mem) for r in "abcd"}}
    rt = {date(y, 12, 1) + timedelta(i): 40.0 * (i % 2) for y in (2020, 2021, 2022) for i in range(20)}
    go = lambda: h.score_rows(tab, 10, truth, list("abcd"), 0, 30.0, 5, rt, 3, dict(min_windows=20))
    assert go()[0]["resorts"] == list("abcd")
    del truth["a"][D + timedelta(7)]                      # one day of truth gone: the resort leaves BOTH sides
    assert go()[0]["resorts"] == list("bcd") and go()[0]["obs"] == pytest.approx(36)
    tab[D]["b"] = {i: (10.0, 8.0) for i in range(8)}      # under 90% of members: gone, and then too few resorts
    assert go() == []


def test_climatology_never_uses_its_own_or_this_winter():
    rt = {date(y, 1, 1) + timedelta(i): 0.0 for y in (2022, 2023, 2024) for i in range(31)}
    rt |= {date(2026, 1, 1) + timedelta(i): 99.0 for i in range(31)} | {date(2027, 1, 1) + timedelta(i): 99.0 for i in range(31)}
    assert h.clim_rate(rt, date(2026, 1, 15), 30) == 0
    assert h.clim_rate(rt, date(2027, 1, 15), 30) == pytest.approx(31 / 124)
    assert h.clim_rate({d: v for d, v in rt.items() if d.year in (2023, 2024, 2026)}, date(2026, 1, 15), 30) is None


def test_storms():
    D = date(2026, 1, 1)
    daily = {D + timedelta(i): v for i, v in enumerate([20, 0, 0, 15, 0, 0, 0, 29, 0, 31])}
    assert [(s[0].day, s[1].day, s[2]) for s in h.storms(daily)] == [(1, 4, 35), (8, 10, 60)]
    assert len(h.storms(daily, 1)) == 1


def test_range_and_gain():
    rng = np.random.default_rng(1)
    o = (rng.random(170) < .4).astype(float)
    good = [dict(d=date(2025, 11, 1) + timedelta(i), p=.9 if x else .1, o=x, c=.4, n_mem=51) for i, x in enumerate(o)]
    s = h.skill(good)
    assert s["lo"] > .5 and s["lo"] < s["bss"] < s["hi"] and s["bss"] == pytest.approx(1 - .01 / np.mean((.4 - o) ** 2))
    noise = h.skill([{**r, "p": float(q)} for r, q in zip(good, rng.random(170))])
    assert noise["lo"] < 0
    w = h.cal_fit(good, "spread")
    assert w[0] == 0 and w[1] > 1
    q = h.cal_apply(w, good)
    g = h.pooled_gain([{**r, "q": float(x)} for r, x in zip(good, q)])
    assert g[0] > 0 and g[1] > 0
    assert h.diff_range(good, [{**r, "p": .4} for r in good])[0] == pytest.approx(s["bss"])


# ---- a small archive, end to end
def write(con, rows, cols, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    con.execute(f"CREATE OR REPLACE TABLE x({cols})")
    con.execute("BEGIN")
    con.executemany(f"INSERT INTO x VALUES ({', '.join('?' * (cols.count(',') + 1))})", rows)
    con.execute("COMMIT")
    con.execute(f"COPY x TO '{path}' (FORMAT parquet)")


FC = ("source VARCHAR, kind VARCHAR, model VARCHAR, resort_id VARCHAR, member INTEGER, issued_at VARCHAR, fetched_at VARCHAR, valid_start VARCHAR, "
      "valid_end VARCHAR, variable VARCHAR, value DOUBLE, unit VARCHAR, elevation_m DOUBLE")


def fc_rows(D, model="ecmwf_ifs_ens", members=2, skip=None, mm=2.0, extra=()):
    t0 = datetime(D.year, D.month, D.day, tzinfo=timezone.utc)
    z = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ")
    out = []
    for m in range(members):
        for k in range(52):
            if skip == (m, k):
                continue
            a, b = t0 + timedelta(hours=6 * k), t0 + timedelta(hours=6 * k + 6)
            for v, x in (("precip", mm * (m + 1)), ("temp_min", -8.0), ("temp_max", -6.0), *extra):
                out.append(("dynamical-ens", "forecast", model, "alta", m, z(t0), "2026-01-01T00:00:00Z", z(a), z(b), v, x, "", 2000.0))
    return out


def blocks(tmp_path, rows):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR, mid DOUBLE, a DOUBLE, b DOUBLE, c0 DOUBLE, c1 DOUBLE)")
    con.execute("INSERT INTO rz VALUES ('alta', 'America/Denver', 3000, 11.5, -0.36, 5, 25)")
    write(con, rows, FC, tmp_path / "month=2025-12/x.parquet")
    h.dynamical_blocks(con, tmp_path / "month=2025-12", SLR, {})
    return con


def test_window_totals_snow_and_cover(tmp_path):
    con = blocks(tmp_path, fc_rows(date(2025, 12, 1), skip=(1, 30)))
    got = h.window_totals(con, [(5, 6, "true")])
    assert [(r[3], r[4]) for r in got] == [(0, 5)]        # member 1 has a hole inside the window: absent, not low
    water = 24 * 2.0
    t = -7.0 - 0.0065 * 1000
    assert got[0][6] == pytest.approx(water) and got[0][5] == pytest.approx(water * (11.5 - 0.36 * t) / 10)


def test_window_is_resort_local_and_dst(tmp_path):
    # 2026-03-08 is 23 h long in Denver: six days from 03-06 are 143 h of blocks
    con = blocks(tmp_path, fc_rows(date(2026, 3, 1), members=1))
    got = h.window_totals(con, [(5, 6, "true"), (6, 6, "mdl = 'gefs'")])
    assert len(got) == 1 and got[0][6] == pytest.approx(2.0 * 143 / 6)


def test_frozen_percent_and_rain(tmp_path):
    con = blocks(tmp_path, fc_rows(date(2025, 12, 1), "gefs", 1, extra=(("frozen_pct_mean", 50.0),)))
    got = h.window_totals(con, [(5, 6, "true")])
    assert got[0][5] == pytest.approx(got[0][6] * .5 * (11.5 - 0.36 * -13.5) / 10)


def test_truth_from_the_archive(tmp_path):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    rows, swe = [], 100.0
    for i in range(8):
        d = datetime(2025, 12, 1, 7, tzinfo=timezone.utc) + timedelta(i)
        swe += 10 if i == 3 else 0
        for v, x in (("swe", swe), ("snow_depth", 50.0), ("temp_max", -4.0), ("temp_min", -6.0)):
            rows.append(("observation", "daily", "S1", v, d.isoformat(), "2026-01-01T00:00:00+00:00", x))
    write(con, rows, "kind VARCHAR, period_label VARCHAR, station_id VARCHAR, variable VARCHAR, valid_start VARCHAR, fetched_at VARCHAR, value DOUBLE", tmp_path / "source=snotel/x.parquet")
    truth, _, _ = h.truth_daily(con, tmp_path, {"alta": ("snotel", "S1")}, {"alta": "America/Denver"}, SLR)
    assert date(2025, 12, 1) not in truth["alta"]          # no reading before it
    assert truth["alta"][date(2025, 12, 4)] == (pytest.approx(13.3), pytest.approx(10))
    assert truth["alta"][date(2025, 12, 5)] == (0.0, 0.0)
    assert h.six(truth, "alta", date(2025, 12, 2), 0) == pytest.approx(13.3) and h.six(truth, "alta", date(2025, 12, 4), 0) is None


def test_regions_are_the_apps():
    got = node("import {RANGES} from './src/lib/outlook.js'; console.log(JSON.stringify(Object.fromEntries(Object.entries(RANGES).map(([k, v]) => [k, v.range]))))")
    for g, rs in h.REGIONS.items():
        assert {got.get(r) for r in rs} == {f"the {g}"}


def test_fill_only_fills(monkeypatch):
    D = date(2021, 1, 1)
    series = {"alta": {D + timedelta(i): {"swe": 100.0 + i} for i in range(1200)}}
    fill = {"S1": {(D + timedelta(i)).isoformat(): {"swe": 100.0 + i, "temp_max": -1.0} for i in range(1200)}}
    fill["S1"]["2021-01-05"]["swe"] = 7.0
    h.fill_gaps(series, {"alta": "S1"}, fill)
    assert series["alta"][date(2021, 1, 5)] == {"swe": 104.0, "temp_max": -1.0}
    shifted = {"S1": {(D + timedelta(i + 1)).isoformat(): {"swe": 100.0 + i} for i in range(1200)}}
    with pytest.raises(SystemExit):
        h.fill_gaps(series, {"alta": "S1"}, shifted)


def test_awdb_reply_is_read_in_metric():
    got = node("""import {readRows, stationsOf} from './scripts/ensrow/fill_awdb.mjs'; const o = {};
      const n = readRows([{stationTriplet: 'S1', data: [{stationElement: {elementCode: 'TMAX', storedUnitCode: 'degF'}, values: [{date: '2021-01-02', value: 32}, {date: '2021-01-03', value: null}]},
        {stationElement: {elementCode: 'WTEQ', storedUnitCode: 'in'}, values: [{date: '2021-01-02', value: 1}]}]}], o);
      console.log(JSON.stringify([n, o, stationsOf('resort_id,tier,station_id,truth_source,station_name,pair_quality\\na,mid,S2,snotel,"X, Y",strict\\nb,mid,S1,snotel,Z,strict\\nc,top,S3,snotel,Z,strict')]))""")
    assert got == [2, {"S1": {"2021-01-02": {"temp_max": 0, "swe": 25.4}}}, ["S1", "S2"]]


def test_app_stations():
    got = h.app_pairs({"resorts": {"alta": {"station": {"id": "766:UT:SNTL"}}, "vail": {}, "stowe": {"station": {"id": "x"}}}})
    assert got == {"alta": ("snotel", "766:UT:SNTL")}
