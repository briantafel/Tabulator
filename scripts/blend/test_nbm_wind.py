"""build_doc of nbm_wind.py: pure Python, no archive. Run: python3 -m pytest scripts/blend/test_nbm_wind.py"""
import math
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import nbm_wind  # noqa: E402

NOW = datetime(2026, 12, 18, 13, 0, tzinfo=timezone.utc)
S = lambda y, m, d, h: int(datetime(y, m, d, h, tzinfo=timezone.utc).timestamp())  # noqa: E731


def test_groups_by_resort_and_cycle_sorted_and_missing_is_none_not_zero():
    rows = [("a", S(2026, 12, 18, 6), S(2026, 12, 18, 18), 41.5), ("a", S(2026, 12, 18, 6), S(2026, 12, 18, 12), None),
            ("a", S(2026, 12, 18, 0), S(2026, 12, 18, 12), math.nan), ("b", S(2026, 12, 18, 6), S(2026, 12, 18, 12), 0.0)]
    d = nbm_wind.build_doc(rows, "local", 1.234, NOW)
    assert d["version"] == "nbm-wind-1" and d["newestCycle"] == "2026-12-18T06:00:00Z" and d["seconds"] == 1.2
    assert d["resorts"]["a"]["2026-12-18T06:00:00Z"] == [["2026-12-18T12:00:00Z", None], ["2026-12-18T18:00:00Z", 41.5]]
    assert d["resorts"]["a"]["2026-12-18T00:00:00Z"] == [["2026-12-18T12:00:00Z", None]]
    assert d["resorts"]["b"]["2026-12-18T06:00:00Z"] == [["2026-12-18T12:00:00Z", 0.0]]   # a real calm block stays 0.0


def test_main_without_resorts_prints_usage():
    assert nbm_wind.main([]) == 2
