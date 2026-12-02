#!/usr/bin/env python3
"""Offline checks of downscale_points.py on a synthetic NBM grid and DEM (no network, no credentials).

    python3 scripts/maps/test_downscale_points.py        (or pytest)

The point of these: the station value is EXACTLY what terrain_pilot.per_day_snow draws (same call, same grids), missing
data stops the run, the anchored value follows anchor.py's arithmetic, and the switch is off unless flags say on."""
import json
import math
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import downscale_points as D  # noqa: E402

BOX = (-112.15, 40.45, -111.35, 41.45)
CYCLE = datetime(2025, 12, 10, 12, tzinfo=timezone.utc)
ST = [{"triplet": "t1:UT:SNTL", "name": "Test A", "lat": 40.58, "lon": -111.64, "elev_ft": 9200.0, "resort": "alta"},
      {"triplet": "t2:UT:SNTL", "name": "Test B", "lat": 40.80, "lon": -111.60, "elev_ft": 7800.0, "resort": None}]
CFG = {"version": "dsp-1", "tz": "America/Denver", "box": list(BOX), "px": 500, "stations": ST, "resort_max_km": 8.0}


def grid():
    la = np.arange(40.0, 41.9, 0.0225)
    lo = np.arange(-112.8, -110.7, 0.0225 / math.cos(math.radians(41)))
    LA, LO = np.meshgrid(la, lo, indexing="ij")
    return LA.ravel(), LO.ravel()


def fake_dem(box, w, h):
    ys = np.linspace(box[3], box[1], h)
    xs = np.linspace(box[0], box[2], w)
    yy, xx = np.meshgrid(ys, xs, indexing="ij")
    return (1500 + 2200 * np.exp(-((xx + 111.64) ** 2 / 0.01 + (yy - 40.58) ** 2 / 0.02)) + 150 * np.sin(yy * 90)).astype("float32")


def fetched(missing=None, drop_lead=None):
    lat, lon = grid()
    rng = np.random.default_rng(3)
    bump = np.exp(-((lon + 111.64) ** 2 / 0.03 + (lat - 40.58) ** 2 / 0.05))
    a, p = {}, {}
    for lead in range(6, 121, 6):
        if lead == drop_lead:
            continue
        w = 0.004 + 0.01 * bump * (1 + 0.5 * math.sin(lead / 9)) + 0.0005 * rng.random(lat.size)   # m of snow in 6 h
        a[lead] = w
        p[lead] = w * 1000 / 12.0      # mm liquid at 12:1
    if missing:
        a[missing[0]][missing[1]] = np.nan
    return {"lat": lat, "lon": lon, "asnow": a, "apcp": p, "keys": {l: f"k{l}" for l in a}, "n_full": lat.size}


@pytest.fixture(scope="module")
def geo():
    f = fetched()
    return D.Geometry(BOX, 500, f["lat"], f["lon"], dem_loader=fake_dem)


def test_station_value_is_the_maps_own_arithmetic(geo):
    f = fetched()
    recs = D.cycle_records(CFG, geo, CYCLE, f, None, {"archived_at": "x"})
    r = recs[0]
    day = next(d for d in r["days"] if d["complete"])
    # recompute from the map's own parts, independently of the record code
    days = D.local_days(CYCLE, "America/Denver", 120)
    parts, cap, _ = D.run_downscale(geo, CYCLE, "America/Denver", days, f["asnow"])
    i = [d["date"] for d in days].index(day["date"])
    q = np.array([[ST[0]["lat"], ST[0]["lon"]]])
    want = max(0.0, float(parts["A"][i](q)[0]) + float(parts["G"][i](q)[0]) * 9200.0 / 1000.0)
    assert abs(day["asnow_ds_in"] - want) < 1e-3
    # the identity base + grad x (H - zbar) = A + G x H when the day has a gradient
    assert abs(day["base_in"] + day["grad_raw_in_per_kft"] * (9200.0 - day["zbar_ft"]) / 1000.0 - (day["A_in"] + day["grad_in_per_kft"] * 9.2)) < 5e-3
    assert r["paid"] == 0 and r["nbm_version"] == "v4.3" and r["schema"] == D.SCHEMA
    assert day["window_utc"] == ["2025-12-11T06:00Z", "2025-12-12T06:00Z"] and day["lead_end_h"] == 42   # 12z cycle: the gates' 24-48 h bin


def test_liquid_follows_the_gates_definition(geo):
    r = D.cycle_records(CFG, geo, CYCLE, fetched(), None, {})[0]
    for d in r["days"]:
        if d["no_pattern"] or d["ds_liquid_mm"] is None:
            continue
        # ds_liquid = APCP x ASNOW_ds / ASNOW_cell  ==  cell + (ASNOW_ds - ASNOW_cell) / r
        rr = d["cell_asnow_in"] * 25.4 / d["cell_apcp_mm"]
        assert abs(d["ds_liquid_mm"] - (d["cell_apcp_mm"] + (d["asnow_ds_in"] - d["cell_asnow_in"]) * 25.4 / rr)) < 0.01


def test_zero_apcp_with_snow_gives_zero_not_missing(geo):
    f = fetched()
    ci = D.to_station_idx(CFG, f["lat"], f["lon"])[0][0]
    for l in (24, 30, 36, 42):
        f["apcp"][l][ci] = 0.0
        f["asnow"][l][ci] = 0.01        # 10 mm of snow in each block, no liquid
    r = D.cycle_records(CFG, geo, CYCLE, f, None, {})[0]
    d = next(x for x in r["days"] if x["lead_end_h"] == 42)
    assert d["ds_liquid_mm"] == 0.0 and d.get("ratio_undefined") is True and d["cell_apcp_mm"] == 0.0


def test_missing_cell_value_stops_the_run(geo):
    f = fetched()
    ci = D.to_station_idx(CFG, f["lat"], f["lon"])[0][0]
    f["asnow"][30][ci] = np.nan
    with pytest.raises(SystemExit):
        D.cycle_records(CFG, geo, CYCLE, f, None, {})


def test_missing_block_is_loud(geo):
    with pytest.raises(SystemExit):
        D.cycle_records(CFG, geo, CYCLE, fetched(drop_lead=30), None, {})


def test_days_and_blocks():
    days = D.local_days(CYCLE, "America/Denver", 120)
    assert [d["blocks"] for d in days[:2]] == [[6, 12, 18], [24, 30, 36, 42]] and not days[0]["complete"]
    full = [d for d in days if d["complete"]]
    assert all(len(d["blocks"]) == 4 for d in full)
    # 12z cycle: the local day that ends 06Z two days after is lead 42 h: the gates' 24-48 h bin
    assert 42 in {d["lead_end_h"] for d in full}


def test_lead_for_each_cycle_and_bin():
    sys.path.insert(0, str(HERE.parent / "verify"))
    import downscale_extract as X
    assert [X.lead_for(12, b) for b in (24, 48, 72)] == [42, 66, 90]
    assert [X.lead_for(0, b) for b in (24, 48, 72)] == [30, 54, 78]


def test_nbm_version_by_cycle_date():
    assert D.nbm_version(datetime(2025, 12, 1, 12, tzinfo=timezone.utc)) == "v4.3"
    assert D.nbm_version(datetime(2025, 1, 5, 12, tzinfo=timezone.utc)) == "v4.2"
    assert D.nbm_version(datetime(2026, 5, 6, 12, tzinfo=timezone.utc)) == "v5.0"
    assert D.nbm_version(datetime(2025, 7, 1, 12, tzinfo=timezone.utc)) == "unlabelled"


def test_switch_is_off_unless_on(tmp_path, monkeypatch):
    monkeypatch.delenv("POINT_ARCHIVE", raising=False)
    p = tmp_path / "flags.json"
    assert D.switch_on(str(p)) is False                       # missing file = off
    p.write_text("{not json")
    assert D.switch_on(str(p)) is False
    p.write_text(json.dumps({"terrain.pointArchive": "preview"}))
    assert D.switch_on(str(p)) is False
    p.write_text(json.dumps({"terrain.pointArchive": "on"}))
    assert D.switch_on(str(p)) is True
    monkeypatch.setenv("POINT_ARCHIVE", "off")
    assert D.switch_on(str(p)) is False


def test_blend_with_an_unclassified_input_is_refused():
    D.check_blend_public({"models": ["ecmwf_ifs025", "gfs_seamless"]})
    with pytest.raises(SystemExit):
        D.check_blend_public({"models": ["ecmwf_ifs025", "snow_forecast"]})
    with pytest.raises(SystemExit):
        D.check_blend_public({})


def test_config_rules(tmp_path):
    bad = dict(CFG, stations=[])
    p = tmp_path / "c.json"
    p.write_text(json.dumps(bad))
    with pytest.raises(SystemExit):
        D.load_config(p)
    edge = dict(CFG, stations=[dict(ST[0], lat=40.46)])
    p.write_text(json.dumps(edge))
    with pytest.raises(SystemExit):
        D.load_config(p)
    p.write_text(json.dumps(CFG))
    assert len(D.load_config(p)["stations"]) == 2


def test_anchored_value_uses_anchor_arithmetic(geo):
    """Synthetic blend/slr/forecast files in a temp public/: F = S x clamp((N + 0.5) / (n + 0.5), 0, 1.5)."""
    import terrain_pilot as tp
    import anchor as A
    f = fetched()
    days = D.local_days(CYCLE, "America/Denver", 120)
    dates = [d["date"] for d in days[1:4]]
    blend = {"fetchedAt": "2025-12-10T14:00:00Z", "version": "blend-v1", "models": ["ecmwf_ifs025"],
             "resorts": {"alta": {"days": [{"date": d, "lead": i, "water": 8.0, "snow": 10.0, "t": -6.0, "models": 3} for i, d in enumerate(dates)]}}}
    slr = {"version": "slr-v3", "a": 11.5, "b": -0.36, "clamp": [5, 25], "warm": {}, "hourly": {}, "regions": {}, "region_of": {}}
    fc = {"generatedAt": "2025-12-10T13:00:00Z", "resorts": [{"id": "alta", "elevation": {"mid": 2986},
          "days": [{"date": d, "snow": 1} for d in dates]}]}
    anc = {"A": A, "tz": "America/Denver", "dates": dates, "total_cm": A_total(blend, dates), "z_m": 2986.0, "pt": [40.58, -111.63],
           "blend_fetched": blend["fetchedAt"], "blend": blend, "slr": slr, "rid": "alta", "forecast_generated": fc["generatedAt"]}
    recs = D.cycle_records(CFG, geo, CYCLE, f, {"alta": anc}, {})
    a = recs[0]["anchored"]
    assert recs[1]["anchored"] is None and "anchored_note" in recs[1]
    assert abs(a["F_in"] - a["S_in"] * a["rho"]) < 1e-3
    assert a["rho"] == pytest.approx(min(1.5, max(0.0, (a["N_in"] + 0.5) / (a["n_in"] + 0.5))), abs=1e-3)
    assert a["blur_applied"] is False and a["blend_total_cm"] == pytest.approx(30.0)
    assert sum(a["S_by_day_in"]) == pytest.approx(a["S_in"], abs=1e-3)
    # a window day the NBM cycle does not have refuses the whole record (never a partial window)
    bad = dict(anc, dates=dates + ["2025-12-30"])
    with pytest.raises(SystemExit):
        D.cycle_records(CFG, geo, CYCLE, f, {"alta": bad}, {})


def A_total(blend, dates):
    return round(sum(d["snow"] for d in blend["resorts"]["alta"]["days"] if d["date"] in dates), 2)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
