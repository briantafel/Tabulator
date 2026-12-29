import json
from pathlib import Path

import count_winters as C

LISTS = json.loads(Path(C.__file__).with_name("lists.json").read_text())


def st(begin, end=None):
    return {"stationElements": [{"elementCode": "PREC", "durationName": "DAILY", "beginDate": begin, "endDate": end}]}


def test_a_winter_counts_only_when_the_record_spans_it():
    assert C.winters(st("2006-10-01 00:00"), C.STAGE_A) == set(range(2006, 2014))
    assert C.winters(st("2006-12-01", "2008-04-29"), C.STAGE_A) == set()
    assert C.winters({"stationElements": [{"elementCode": "WTEQ", "durationName": "DAILY", "beginDate": "1990-01-01"}]}, C.STAGE_A) == set()


def test_three_couples_must_share_no_station():
    assert C.three_apart([("a", "b", 0), ("c", "d", 0), ("e", "f", 0)])
    assert not C.three_apart([("a", "b", 0), ("c", "d", 0), ("a", "e", 0), ("c", "f", 0)])


def listed(begin="1990-10-01"):
    return [{"stationTriplet": s["id"], "name": s["name"], "latitude": s["lat"], "longitude": s["lon"], "elevation": s["elev_m"] * C.FT,
             **st(begin, "2100-01-01")} for s in LISTS["stations"]]


def test_a_couple_is_at_its_midpoint_and_near_stations_are_held_out():
    at = {k: (40.0, -110.0 + x) for k, x in {"a": 0, "b": .1, "c": 1, "d": 1.1, "e": -1, "f": -1.1}.items()}
    cs = [(i, j, (40.0, (at[i][1] + at[j][1]) / 2)) for i, j in ("ab", "cd", "ef")]
    assert C.trained((40.0, -110.0), cs)
    assert not C.trained((40.0, -110.0), cs, ((40.0, -110.0),), at)     # a and b go
    assert not C.trained((40.0, -108.9), cs)                            # e and f are over 100 km away


def test_the_minimum_needs_25_pairs_in_4_ranges_of_two_or_more():
    rows = [("A", True)] * 20 + [("B", True)] * 3 + [("C", True)] * 2
    assert "NOT MET" in C.verdict(rows + [("D", True)])
    assert "NOT MET" in C.verdict(rows + [("D", False)] * 5)
    assert C.verdict(rows + [("D", True)] * 2).endswith("MET on listed dates")


def test_the_pool_keeps_stations_far_from_resorts_and_leaves_out_other_networks():
    rows = [{"stationTriplet": i, "latitude": 40, "longitude": -110, "elevation": 9000} for i in ("1:UT:SNTL", "2:UT:SCAN", "3:AK:SNTL")]
    assert [s["id"] for s in C.pool(rows)] == ["1:UT:SNTL"]


def test_report_counts_utah_only_in_stage_b_and_finds_pine_creek_pass():
    out = C.report(listed(), LISTS)
    assert "STAGE A (42 pairs outside Utah)" in out and "STAGE B (55 pairs, Utah in)" in out
    assert "Pine Creek Pass / Phillips Bench: 10 winters 2004-14, 9 winters 2014-23" in out
    assert "STAGE A (42 pairs outside Utah): 0 pairs" in C.report(listed("2010-10-01"), LISTS)      # 4 winters each: too few


def test_winter_2023_24_is_not_a_training_winter():
    assert list(C.TRAIN) == list(range(2014, 2023))
    assert C.winters(st("2023-10-01"), C.TRAIN) == set()
