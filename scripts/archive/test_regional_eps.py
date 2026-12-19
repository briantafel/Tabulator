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


def test_dwd_profile_files_use_v1_level_type_100_and_convert_pa_to_hpa(monkeypatch):
    tree = {
        "T/lvt1/": ["100/", "150/"],
        "T/lvt1/100/lv1/": ["85000/", "50000/", "97550/"],
        "T/lvt1/100/lv1/85000/r/2026-12-18T03:00/e/": ["1/", "2/"],
        "T/lvt1/100/lv1/50000/r/2026-12-18T03:00/e/": ["1/", "2/"],
    }
    for lv in ("85000", "50000"):
        for m in ("1", "2"):
            tree[f"T/lvt1/100/lv1/{lv}/r/2026-12-18T03:00/e/{m}/s/"] = ["PT003H00M.grib2", "PT004H00M.grib2", "PT009H00M.grib2"]
    tree["T/lvt1/100/lv1/50000/r/2026-12-18T03:00/e/2/s/"] = ["PT003H00M.grib2"]  # lead 9 half published at 500 hPa

    monkeypatch.setattr(R, "ls", lambda url: tree.get(url.split("/p/")[1]))
    got = R.dwd_profile_files("icon-d2-eps", datetime(2026, 12, 18, 3, tzinfo=timezone.utc), "t", {3, 9}, 2)
    assert sorted(got) == [(3, 500), (3, 850), (9, 850)]  # lead 4 not wanted, lead 9 incomplete at 500 hPa, 975.5 hPa skipped
    assert got[(3, 850)] == [f"{R.DWD}/icon-d2-eps/p/T/lvt1/100/lv1/85000/r/2026-12-18T03:00/e/{m}/s/PT003H00M.grib2" for m in ("1", "2")]


def test_dwd_profile_files_without_pressure_levels_returns_nothing(monkeypatch):
    monkeypatch.setattr(R, "ls", lambda url: ["150/"])
    assert R.dwd_profile_files("icon-d2-eps", datetime(2026, 12, 18, 3, tzinfo=timezone.utc), "t", {3}, 2) == {}


def test_profile_bounds_cover_300hpa_height_and_wind():
    assert R.profile_bounds("z_300hpa")[1] > 9500
    assert R.profile_bounds("u_850hpa") and R.profile_bounds("w_700hpa")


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
