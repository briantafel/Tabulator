"""Tests for extra_models.py (no network): python3 -m pytest scripts/archive/test_extra_models.py"""
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import extra_models as em  # noqa: E402
from upper_air import parse_noaa_idx  # noqa: E402

C = datetime(2026, 11, 18, 12, tzinfo=timezone.utc)


def test_blocks_difference_run_totals_and_use_hourly_extremes():
    acc = {6: {"precip": np.array([4.0, 0.0])}, 12: {"precip": np.array([10.0, -0.2])}}
    inst = {h: {"t": np.array([-5.0 + h, 1.0]), "wind": np.array([10.0 * h, 0.0])} for h in range(1, 13)}
    b = {(s.hour, v): a for s, e, v, u, a in em.build_blocks(C, acc, inst, 12)}
    assert list(b[(12, "precip")]) == [4.0, 0.0]          # 12–18 UTC block = first 6 h
    assert list(b[(18, "precip")]) == [6.0, 0.0]          # 10 − 4; −0.2 packing noise → 0
    assert list(b[(12, "temp_min")]) == [-4.0, 1.0] and list(b[(12, "temp_max")]) == [1.0, 1.0]
    assert list(b[(18, "wind_speed_max")]) == [120.0, 0.0]


def test_negative_block_fails_loudly():
    acc = {6: {"precip": np.array([9.0])}, 12: {"precip": np.array([3.0])}}  # not a run total
    with pytest.raises(RuntimeError, match="not a run-total"):
        em.build_blocks(C, acc, {}, 12)


def test_missing_accumulation_drops_the_block_never_zero():
    acc = {12: {"precip": np.array([5.0])}}  # lead 6 missing
    blocks = em.build_blocks(C, acc, {}, 12)
    assert blocks == []


def test_temps_need_five_of_six_hours():
    acc = {6: {"precip": np.array([1.0])}}
    inst = {h: {"t": np.array([0.0])} for h in (1, 2, 3, 4)}
    assert {v for _, _, v, _, _ in em.build_blocks(C, acc, inst, 6)} == {"precip"}


HRRR_IDX = """1:0:d=2026111812:REFC:entire atmosphere:6 hour fcst:
2:100:d=2026111812:TMP:2 m above ground:6 hour fcst:
3:200:d=2026111812:UGRD:10 m above ground:6 hour fcst:
4:300:d=2026111812:VGRD:10 m above ground:6 hour fcst:
5:400:d=2026111812:APCP:surface:0-6 hour acc fcst:
6:500:d=2026111812:APCP:surface:5-6 hour acc fcst:
7:600:d=2026111812:ASNOW:surface:0-6 hour acc fcst:
8:700:d=2026111812:TMP:surface:6 hour fcst:
"""


def test_hrrr_picks_run_total_not_hourly_accumulation():
    p = em.hrrr_picks(parse_noaa_idx(HRRR_IDX), 6)
    assert [(e["start"], v) for e, v, _, _ in p] == [(100, "t"), (200, "u"), (300, "v"), (400, "precip"), (600, "snow")]
    assert {v for _, v, _, _ in em.hrrr_picks(parse_noaa_idx(HRRR_IDX.replace("6 hour fcst", "7 hour fcst")), 7)} == {"t", "u", "v"}
    snow = {v: tf for _, v, _, tf in p}["snow"]
    assert snow(0.05) == 5.0  # m → cm


def test_split_makes_wind_speed_in_kmh():
    acc, inst = em.split({6: {"u": np.array([3.0]), "v": np.array([4.0]), "t": np.array([1.0]), "precip": np.array([2.0])}})
    assert inst[6]["wind"][0] == pytest.approx(18.0) and acc[6]["precip"][0] == 2.0


def test_hrdps_url():
    u = em.hrdps_url(em.MSC_ROOTS[0], C, 6, "APCP", "Sfc")
    assert u == ("https://dd.weather.gc.ca/20261118/WXO-DD/model_hrdps/continental/2.5km/12/006/"
                 "20261118T12Z_MSC_HRDPS_APCP_Sfc_RLatLon0.0225_PT006H.grib2")


def test_hrrr_day_style_accumulation_label():
    idx = HRRR_IDX.replace("6 hour fcst", "24 hour fcst").replace("0-6 hour acc fcst", "0-1 day acc fcst").replace("5-6 hour acc", "23-24 hour acc")
    assert {v for _, v, _, _ in em.hrrr_picks(parse_noaa_idx(idx), 24)} == {"t", "u", "v", "precip", "snow"}


def test_aigefs_url_and_member_rows():
    assert em.aigefs_url(C, 7, 24).endswith("aigefs.20261118/12/mem007/model/atmos/grib2/aigefs.t12z.sfc.f024.grib2")
    members = {3: {6: {"precip": np.array([1.0])}, 12: {"precip": np.array([3.5])}}}
    rows = em.to_rows("aigefs", {**em.MODELS["aigefs"], "last": 12}, C, ["alta"], {"alta": (0, 40.6, -111.6)},
                      members, "2026-11-18T23:00:00Z", "rid")
    assert [(r["member"], r["valid_start"], r["value"]) for r in rows] == [
        (3, "2026-11-18T12:00:00Z", 1.0), (3, "2026-11-18T18:00:00Z", 2.5)]


def test_range_cycles_newest_first_inclusive():
    c = em.range_cycles("20250430-20250501,20241101-20241101", (0, 12))
    assert c[0] == datetime(2025, 5, 1, 12, tzinfo=timezone.utc) and c[-1] == datetime(2024, 11, 1, 0, tzinfo=timezone.utc)
    assert len(c) == 6


def test_gust_blocks_take_the_highest_hour_and_need_five_of_six():
    inst = {h: {"gust": np.array([10.0 * h, np.nan if h < 3 else 5.0])} for h in range(1, 7)}
    (start, end, var, unit, a), = em.build_gust_blocks(C, inst, 6)
    assert (start, var, unit, a[0]) == (C, "gust_max", "km/h", 60.0) and np.isnan(a[1])   # 4 hours only → no value, not 0
    assert em.build_gust_blocks(C, {h: inst[h] for h in range(1, 5)}, 6) == []


def test_hrrr_gust_pick_is_the_surface_instant_in_kmh():
    idx = parse_noaa_idx("1:0:d=x:GUST:surface:6 hour fcst:\n2:100:d=x:WIND:10 m above ground:5-6 hour max fcst:\n3:200:d=x:TMP:surface:6 hour fcst:\n")
    (e, name, unit, tf), = em.hrrr_gust_picks(idx, 6)
    assert (e["start"], name, unit) == (0, "gust", "km/h") and tf(10.0) == 36.0
    assert em.hrrr_gust_picks(idx, 7) == []


def test_gust_rows_match_wind_tagging_and_never_carry_wind():
    cfg = {**em.MODELS["hrdps-gust"], "last": 6}
    vals = {h: {"gust": np.array([20.0])} for h in range(1, 7)}
    rows = em.to_rows("hrdps-gust", cfg, C, ["whistler"], {"whistler": (0, 50.1, -122.9)}, {None: vals}, "f", "rid")
    assert [(r["source"], r["model"], r["tier"], r["variable"], r["value"], r["parser_version"]) for r in rows] == [
        ("msc-hrdps", "hrdps", "mid", "gust_max", 20.0, em.PARSER_VERSION)]


def test_gust_entries_are_separate_from_the_core_models():
    assert list(em.MODELS) == ["hrrr", "hrdps", "hrdps-gust", "hrdps-gustmax", "hrrr-gust", "aigefs"]
    assert "require" not in em.MODELS["hrdps"] and "files" not in em.MODELS["hrdps"]
    assert em.MODELS["hrdps-gust"]["files"] == em.HRDPS_GUST_FILES and set(em.COLLECT) == set(em.MODELS)


def test_gust_max_field_is_kept_hourly_as_issued_and_apart_from_gust_max():
    cfg = {**em.MODELS["hrdps-gustmax"], "last": 6}
    vals = {h: {"gustmax": np.array([10.0 * h])} for h in (1, 2, 4)}   # hour 3 missing → no row, not 0
    rows = em.to_rows("hrdps-gustmax", cfg, C, ["whistler"], {"whistler": (0, 50.1, -122.9)}, {None: vals}, "f", "rid")
    assert [(r["variable"], r["model"], r["value"], r["valid_start"], r["valid_end"], r["period_label"]) for r in rows] == [
        ("gust_hrdps_max", "hrdps", v, t, t, "window-unstated")
        for v, t in ((10.0, "2026-11-18T13:00:00Z"), (20.0, "2026-11-18T14:00:00Z"), (40.0, "2026-11-18T16:00:00Z"))]


@pytest.mark.parametrize("only,ran", [("hrrr-gust", ["hrrr-gust"]), ("hrrr", ["hrrr"])])
def test_range_runs_gust_history_only_when_named(monkeypatch, tmp_path, only, ran):
    seen = []

    def boom(name):
        def f(*_):
            seen.append(name)
            raise RuntimeError("stop")
        return f
    for name in em.COLLECT:
        monkeypatch.setitem(em.COLLECT, name, boom(name))
    monkeypatch.delenv("R2_BUCKET", raising=False)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    monkeypatch.setattr(sys, "argv", ["x", str(tmp_path), "--dry-run", "--only", only, "--range", "20250101-20250101"])
    assert em.main() == 1 and sorted(set(seen)) == ran
