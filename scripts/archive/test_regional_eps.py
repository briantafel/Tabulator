"""Tests for regional_eps.py without the network or ecCodes.

    python3 -m pytest scripts/archive/test_regional_eps.py
"""
import math
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import regional_eps as R  # noqa: E402

RESORTS = [{"id": "zermatt", "latlon": [46.0, 7.73]}, {"id": "alta", "latlon": [40.59, -111.64]}]
CLAT = np.radians(np.array([46.0, 46.5, 45.0]))
CLON = np.radians(np.array([7.73, 8.5, 6.0]))


def test_nearest_cells_keeps_only_resorts_inside_the_domain():
    cells = R.nearest_cells(CLAT, CLON, RESORTS, 5.0)
    assert set(cells) == {"zermatt"}
    assert cells["zermatt"][0] == 0 and cells["zermatt"][1] < 0.01


def test_blocks_difference_accumulations_and_skip_partial_blocks(monkeypatch):
    # Accumulated precip grows 1 mm per hour; member 1 only. 00z run, leads 0–12.
    def fake_messages(raw):
        var, lead = raw.decode().split(":")
        lead = int(lead)
        vals = {"tot_prec": float(lead), "t_2m": 273.15 - lead, "u_10m": 3.0, "v_10m": 4.0}[var]
        yield {"perturbationNumber": 1, "typeOfEnsembleForecast": 192}, np.array([vals, vals, vals])

    monkeypatch.setattr(R, "grib_messages", fake_messages)
    monkeypatch.setattr(R, "http", lambda url, **k: url.encode())
    files = {v: {l: [f"{v}:{l}"] for l in range(0, 13)} for v in ("tot_prec", "t_2m", "u_10m", "v_10m")}
    cfg = dict(source="dwd-icon-eps", max_km=5.0)
    consts = {"clat": CLAT, "clon": CLON, "hsurf": np.array([1620.0, 0, 0])}
    rt = datetime(2026, 11, 11, 0, tzinfo=timezone.utc)
    rows = R.collect_run("icon-eu-eps", cfg, rt, RESORTS, files, consts, "2026-11-11T05:00:00Z", "t")
    by = {(r["valid_start"], r["variable"]): r for r in rows}
    assert {r["resort_id"] for r in rows} == {"zermatt"}
    assert by[("2026-11-11T00:00:00Z", "precip")]["value"] == 6.0
    assert by[("2026-11-11T06:00:00Z", "precip")]["value"] == 6.0
    assert ("2026-11-11T12:00:00Z", "precip") not in by  # 12–18 is not covered: no row, not zero
    assert by[("2026-11-11T00:00:00Z", "temp_min")]["value"] == -6.0  # instants 1..6 h
    assert math.isclose(by[("2026-11-11T00:00:00Z", "wind_speed_max")]["value"], 18.0)  # 5 m/s
    assert by[("2026-11-11T00:00:00Z", "precip")]["elevation_m"] == 1620
    assert by[("2026-11-11T00:00:00Z", "precip")]["issued_at"] == "2026-11-11T00:00:00Z"


def test_d2_run_starting_mid_block_skips_the_partial_first_block(monkeypatch):
    def fake_messages(raw):
        var, lead = raw.decode().split(":")
        yield {"perturbationNumber": 3}, np.array([float(lead)] * 3)

    monkeypatch.setattr(R, "grib_messages", fake_messages)
    monkeypatch.setattr(R, "http", lambda url, **k: url.encode())
    files = {"tot_prec": {l: [f"tot_prec:{l}"] for l in range(0, 10)}}
    rt = datetime(2026, 11, 11, 3, tzinfo=timezone.utc)
    rows = R.collect_run("icon-d2-eps", dict(source="dwd-icon-eps", max_km=5.0), rt, RESORTS, files,
                         {"clat": CLAT, "clon": CLON}, "x", "t")
    starts = {r["valid_start"] for r in rows}
    assert starts == {"2026-11-11T06:00:00Z"}  # 03–06 partial skipped, 06–12 full
    assert rows[0]["value"] == 6.0 and rows[0]["member"] == 3


def test_implausible_values_fail_loudly():
    import pytest
    rows = [{"variable": "temp_min", "value": 260.0}]  # Kelvin slipped through
    with pytest.raises(RuntimeError, match="implausible"):
        R.check_plausible(rows)
    R.check_plausible([{"variable": "temp_min", "value": -12.0}, {"variable": "precip", "value": 4.2}])


# ---------------------------------------------------------------- profiles (2026-11-11)
def test_profile_leads_land_on_synoptic_hours():
    assert R.profile_leads(0, 24) == [0, 6, 12, 18, 24]
    assert R.profile_leads(3, 27) == [3, 9, 15, 21, 27]  # ICON-D2 03z/15z


def test_dwd_profile_files_read_isobaric_levels_in_pa(monkeypatch):
    # Layout from probe run 50293299333 (2026-12-18): p/T/lvt1/100/lv1/<Pa>/r/<run>/e/<member>/s/PT<lll>H00M.grib2
    run = "2026-11-11T03:00"
    tree = {
        "T/lvt1/100/lv1/": ["100000/", "97500/", "85000/", "30000/"],
        f"T/lvt1/100/lv1/85000/r/{run}/e/": ["01/", "02/"],
        f"T/lvt1/100/lv1/97500/r/{run}/e/": ["01/", "02/"],
        f"T/lvt1/100/lv1/100000/r/{run}/e/": ["01/"],  # one member only: not complete, skipped
    }
    seen = []

    def fake_ls(url):
        seen.append(url)
        rel = url.split("/p/")[1]
        if rel in tree:
            return tree[rel]
        if rel.endswith("/s/"):
            return ["PT003H00M.grib2", "PT004H00M.grib2", "PT009H00M.grib2"]
        return None

    monkeypatch.setattr(R, "ls", fake_ls)
    rt = datetime(2026, 11, 11, 3, tzinfo=timezone.utc)
    got = R.dwd_profile_files("icon-d2-eps", rt, "t", {3, 9}, 2)
    assert sorted(got) == [(3, 850), (3, 975), (9, 850), (9, 975)]  # 300 hPa not wanted, lead 4 not synoptic
    assert len(got[(3, 850)]) == 2 and got[(3, 850)][0].endswith("/85000/r/2026-11-11T03:00/e/01/s/PT003H00M.grib2")
    assert not any("/lvt1/150/" in u for u in seen)  # model levels never read


def test_dwd_profile_files_fail_loudly_if_level_folders_are_not_pa(monkeypatch):
    monkeypatch.setattr(R, "ls", lambda url: ["850/", "500/"])
    try:
        R.dwd_profile_files("icon-d2-eps", datetime(2026, 11, 11, 3, tzinfo=timezone.utc), "t", {3}, 2)
    except RuntimeError as e:
        assert "not pressures in Pa" in str(e)
    else:
        raise AssertionError("expected a loud failure")


def test_profile_rows_are_instants_with_units_converted_and_fills_dropped(monkeypatch):
    def fake_messages(raw):
        kind = raw.decode()
        if kind == "fi":
            yield {"perturbationNumber": 2, "level": 700}, np.array([30000.0, 0, 0])
        elif kind == "t":
            yield {"perturbationNumber": 2, "level": 700}, np.array([263.15, 0, 0])
            yield {"perturbationNumber": 2, "level": 500}, np.array([999.0, 0, 0])  # other level: ignored
        elif kind == "hz":  # HZEROCL fill
            yield {"perturbationNumber": 1}, np.array([-999.0, 0, 0])
        else:  # SNOWLMT "not defined"
            yield {"perturbationNumber": 1}, np.array([9999.0, 0, 0])

    monkeypatch.setattr(R, "grib_messages", fake_messages)
    monkeypatch.setattr(R, "http", lambda url, **k: url.encode())
    consts = {"clat": CLAT, "clon": CLON, "hsurf": np.array([1620.0, 0, 0])}
    rt = datetime(2026, 11, 11, 0, tzinfo=timezone.utc)
    fields = [(6, "fi", "z_700hpa", "m", R.DWD_PROFILE["fi"][3], 700),
              (6, "t", "t_700hpa", "C", R.DWD_PROFILE["t"][3], 700),
              (6, "hz", "freezing_level", "m", lambda a: a, None),
              (6, "sl", "snow_limit", "m", lambda a: a, None)]
    rows = R.profile_rows("icon-d2-eps", dict(source="dwd-icon-eps", max_km=5.0), rt, RESORTS, fields, consts, "f", "r")
    by = {r["variable"]: r for r in rows}
    assert set(by) == {"z_700hpa", "t_700hpa"}  # −999 and 9999 fills are missing, not values
    assert math.isclose(by["z_700hpa"]["value"], 3059.15, abs_tol=0.01)
    assert by["t_700hpa"]["value"] == -10.0
    assert by["t_700hpa"]["valid_start"] == by["t_700hpa"]["valid_end"] == "2026-11-11T06:00:00Z"
    assert by["t_700hpa"]["period_label"] == "instant" and by["t_700hpa"]["member"] == 2
    R.check_plausible(rows)


def test_profile_rows_accept_a_level_coded_in_pa(monkeypatch):
    monkeypatch.setattr(R, "grib_messages", lambda raw: iter([({"perturbationNumber": 1, "level": 85000}, np.array([263.15, 0, 0]))]))
    monkeypatch.setattr(R, "http", lambda url, **k: url.encode())
    consts = {"clat": CLAT, "clon": CLON, "hsurf": np.array([1620.0, 0, 0])}
    rows = R.profile_rows("icon-d2-eps", dict(source="dwd-icon-eps", max_km=5.0), datetime(2026, 11, 11, 0, tzinfo=timezone.utc),
                          RESORTS, [(6, "/e/01/x", "t_850hpa", "C", R.DWD_PROFILE["t"][3], 850)], consts, "f", "r")
    assert [r["value"] for r in rows] == [-10.0]


# ---------------------------------------------------------------- time limit and carry-over (2026-12-18)
def _surface_fakes(monkeypatch, calls):
    def fake_messages(raw):
        var, lead = raw.decode().split(":")[:2]
        yield {"perturbationNumber": 1}, np.array([float(lead), 0.0, 0.0])

    def fake_http(url, **k):
        calls.append(url)
        return url.encode()

    monkeypatch.setattr(R, "grib_messages", fake_messages)
    monkeypatch.setattr(R, "http", fake_http)


def test_checkpoint_resumes_without_refetching_and_gives_identical_rows(monkeypatch, tmp_path):
    calls = []
    _surface_fakes(monkeypatch, calls)
    consts = {"clat": CLAT, "clon": CLON, "hsurf": np.array([1620.0, 0, 0])}
    rt = datetime(2026, 11, 11, 0, tzinfo=timezone.utc)
    files = {"tot_prec": {l: [f"tot_prec:{l}:/e/01/"] for l in range(0, 13)},
             "t_2m": {l: [f"t_2m:{l}:/e/01/"] for l in range(0, 13)}}
    cfg = dict(source="dwd-icon-eps", max_km=5.0)
    first = R.collect_run("icon-eu-eps", cfg, rt, RESORTS, files, consts, "f", "r", partial=tmp_path)
    assert sorted(p.name for p in tmp_path.glob("*.npz")) == ["t_2m.npz", "tot_prec.npz"]
    n = len(calls)
    again = R.collect_run("icon-eu-eps", cfg, rt, RESORTS, files, consts, "f", "r", partial=tmp_path)
    assert len(calls) == n  # nothing re-read
    assert again == first
    # a checkpoint for other leads is not trusted
    files["tot_prec"][13] = ["tot_prec:13:/e/01/"]
    R.collect_run("icon-eu-eps", cfg, rt, RESORTS, files, consts, "f", "r", partial=tmp_path)
    assert len(calls) == n + 14


def test_deadline_stops_a_run_and_keeps_finished_variables(monkeypatch, tmp_path):
    calls = []
    _surface_fakes(monkeypatch, calls)
    consts = {"clat": CLAT, "clon": CLON, "hsurf": np.array([1620.0, 0, 0])}
    rt = datetime(2026, 11, 11, 0, tzinfo=timezone.utc)
    files = {"tot_prec": {l: [f"tot_prec:{l}:/e/01/"] for l in range(0, 13)},
             "t_2m": {l: [f"t_2m:{l}:/e/01/"] for l in range(0, 13)}}
    clock = iter([0.0, 100.0])  # first variable before the deadline, second after
    monkeypatch.setattr(R.time, "time", lambda: next(clock, 100.0))
    try:
        R.collect_run("icon-eu-eps", dict(source="dwd-icon-eps", max_km=5.0), rt, RESORTS, files, consts, "f", "r",
                      partial=tmp_path, deadline=50.0)
    except R.OutOfTime:
        pass
    else:
        raise AssertionError("expected OutOfTime")
    assert [p.name for p in tmp_path.glob("*.npz")] == ["tot_prec.npz"]


def test_lost_runs_are_reported_once_and_old_profiles_are_known_lost():
    cfg = {"icon-eu-eps": dict(runs=(0, 12)), "icon-d2-eps": dict(runs=(3, 15))}
    now = datetime(2026, 12, 19, 13, 30, tzinfo=timezone.utc)  # EU 18 12z is 25.5 h old, D2 18 15z 22.5 h
    lost, known = R.lost_runs(cfg, set(), now)
    assert lost == ["icon-eu-eps-2026121812: LOST — never archived, and now older than the 23 h the server keeps it"]
    lost, known = R.lost_runs(cfg, {"icon-eu-eps-2026121812"}, now)
    assert lost and "+profile-2026121812" in lost[0]  # after the cut-over: a lost profile fails
    now = datetime(2026, 12, 18, 11, 0, tzinfo=timezone.utc)  # EU 17 12z, 23 h old, before the cut-over
    lost, known = R.lost_runs(cfg, {"icon-eu-eps-2026121712"}, now)
    assert not lost and known and "known lost" in known[0]


def test_not_collected_entries_need_reason_and_date():
    for k, (why, since) in R.NOT_COLLECTED.items():
        assert why and len(since) == 10
    assert set(R.PROFILE_VARS) == {m for m, c in R.MODELS.items() if c["kind"] == "dwd"}
