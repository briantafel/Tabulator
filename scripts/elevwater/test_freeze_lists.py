"""The station picker on made-up stations."""
import random

import pytest

import freeze_lists as F

R = [{"id": "hill", "state": "WY", "pt": (43.6, -110.8), "mid_m": 2500.0}, {"id": "utah", "state": "UT", "pt": (40.6, -111.6), "mid_m": 2700.0},
     {"id": "tahoe", "state": "CA", "pt": (39.2, -120.2), "mid_m": 2300.0}]


def s(n, st, lat, lon, ft, begin="1980-10-01 00:00", end="2100-01-01 00:00", **k):
    return {"stationTriplet": f"{n}:{st}:SNTL", "name": str(n), "latitude": lat, "longitude": lon, "elevation": ft, "beginDate": begin, "endDate": end, **k}


BASE = [s(1, "WY", 43.60, -110.80, 6500), s(2, "WY", 43.65, -110.85, 9500), s(3, "WY", 43.58, -110.78, 8000), s(4, "WY", 43.55, -110.75, 9200),
        s(5, "UT", 40.60, -111.60, 6700), s(6, "UT", 40.62, -111.62, 9000), s(7, "WY", 43.61, -110.81, 5000, begin="2025-01-01 00:00"),
        s(8, "WY", 43.61, -110.82, 4500, end="2020-01-01 00:00"), s(9, "WY", 41.0, -105.0, 9000)]


def test_largest_gap_first_each_station_once_any_order():
    want = F.build(BASE, [], R)
    assert [(p["low"], p["high"]) for p in want["pairs"] if not p["forward_only"]] == [("1:WY:SNTL", "2:WY:SNTL"), ("3:WY:SNTL", "4:WY:SNTL")]
    for i in range(5):
        x = BASE[:]
        random.Random(i).shuffle(x)
        assert F.build(x, [], R) == want
    assert want["counts"]["pairs_past_winters"] == 2 and want["counts"]["pairs_forward_only"] == 1


def test_utah_is_forward_only_and_closed_or_far_stations_are_out():
    d = F.build(BASE, [], R)
    assert [p["range"] for p in d["pairs"] if p["forward_only"]] == ["Utah"]
    assert not {"7:WY:SNTL", "8:WY:SNTL", "9:WY:SNTL"} & {x["id"] for x in d["stations"]}


def test_readings_and_duplicates_are_refused():
    with pytest.raises(SystemExit, match="never readings"):
        F.build([{**BASE[0], "data": [1]}], [], R)
    with pytest.raises(SystemExit, match="twice"):
        F.build([BASE[0], BASE[0]], [], R)


def test_gauge_and_pillow_are_needed_when_the_list_says():
    e = [{"elementCode": "WTEQ"}]
    assert not F.build([{**BASE[0], "stationElements": e}], [], R)["stations"]
    assert F.build([{**BASE[0], "stationElements": e + [{"elementCode": "PREC"}]}], [], R)["stations"]


def test_boards_below_mid_near_a_resort_and_not_in_seen_states():
    b = lambda i, st, lat, lon, z: {"id": i, "source": "cocorahs", "name": i, "state": st, "lat": lat, "lon": lon, "elevation_m": z}  # noqa: E731
    d = F.build([], [b("in", "WY", 43.6, -110.8, 1950), b("high", "WY", 43.6, -110.8, 2450), b("far", "WY", 43.9, -110.8, 1950),
                     b("ca", "CA", 39.2, -120.2, 1800), b("none", "WY", 43.6, -110.8, None)], R)
    assert [x["id"] for x in d["boards"]] == ["in"]


def test_the_repo_has_40_western_resorts_with_mid_heights():
    assert len(F.western_resorts()) == 40


def test_guard_tiers():
    d = F.build(BASE, [], R)
    assert {g["id"]: g["tier"] for g in d["guard"] if g["resort"] == "hill"} == {"1:WY:SNTL": "below", "2:WY:SNTL": "above", "3:WY:SNTL": "mid", "4:WY:SNTL": "above"}
