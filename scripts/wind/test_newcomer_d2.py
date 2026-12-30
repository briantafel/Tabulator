"""Tests of newcomer_d2.py on made-up data."""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dev_score as ds  # noqa: E402
import live_core as live  # noqa: E402
import newcomer_d2 as n  # noqa: E402
import wind_core as c  # noqa: E402

LINE = ("wind-dev (all)\tPull\t2027-01-05T15:00:00.1Z     D2: 35 stations, 265 station-days, {w} windy; CSI 0.389, D0R 0.316 on the same days "
        "(same as today 0.1); gain on D0R 0.073 [{lo}, {hi}]: no difference shown; (e) {s}")


def log(w=24, lo="-0.31", hi="0.42", s="holds"):
    head = "wind-dev (all)\tPull\t2027-01-05T15:00:00.1Z "
    other = LINE.format(w=99, lo="0.1", hi="0.2", s="holds")
    return "\n".join([head + "new days, open stations: 9 station-days, 9 windy", head + "  both readings, 9 station-days", other,
                      head + "season so far, open stations: 265 station-days, 24 windy", head + "  ordinary readings, 100 station-days",
                      other.replace("; (e) holds", ""), head + "  both readings, 265 station-days", LINE.format(w=w, lo=lo, hi=hi, s=s),
                      head + "season so far, BRW, EMPUT, SLIDE (position check failed; apart): 5 station-days, 1 windy",
                      head + "  both readings, 5 station-days", other])


def test_not_in_force():
    if n.PIN is None:
        assert "NOT IN FORCE" in n.draft()["DRAFT"] and not n.FINAL.exists()
        with pytest.raises(c.Refused, match="not in force"):
            n.load_rules()
    else:
        assert "DRAFT" not in n.load_rules()


def test_the_stations_are_the_locked_tests_and_the_four_carry_the_dev_terrain():
    groups, d2 = live.load_rules()["groups"], n.draft()
    assert [s["id"] for k in ("colorado_four", "new_summits") for s in groups[k]["stations"]] == list(n.FOUR + n.ELEVEN)
    assert set(n.FOUR + n.ELEVEN) | {"what"} == set(d2["stations"])
    dev = json.loads((n.HERE / "dev-stations.json").read_text())
    for s in n.FOUR:
        assert d2["stations"][s] == [dev["iem:" + s]["ground_m"], dev["iem:" + s]["lower_share"]]


def test_the_number_is_the_dev_scorers():
    x = n.draft()["candidate"]
    p = {"b": x["b"], "c": x["c"], "dz": x["gap_km_held_between"], "m": {"ordinary": x["m"]}}
    for ground in (2700.0, 3300.0, 3790.0, 4500.0):   # inside, near and beyond both ends
        row = {"f": 60.0, "dz": (3797.3 - ground) / 1000, "exposure": 0.986, "reading": "ordinary"}
        assert math.isclose(60 * n.multiplier(n.draft(), "K0CO", ground), ds.value("D2", row, p), rel_tol=1e-12)
    with pytest.raises(c.Stop):
        n.multiplier(n.draft(), "K0CO", math.nan)


def test_only_the_deciding_line_is_read_and_it_must_hold():
    assert n.e_line(log())["windy"] == 24
    full = {**n.draft(), "lucky_pass": {"table": ["x"]}}
    done = n.final(full, 7, n.e_line(log()))
    assert "DRAFT" not in done and done["entry"]["run"] == 7 and "DRAFT" in full
    for bad in (log(s="open"), log(w=19), log(lo="None", hi="None"), log(lo="-0.3", hi="-0.1"), log(s="fails", hi="-0.1")):
        with pytest.raises(c.Refused):
            n.final(full, 7, n.e_line(bad))
    with pytest.raises(c.Refused):
        n.e_line("nothing here")


def test_the_real_weekly_line_is_understood():
    m = {"station_days": 200, "windy_days": 25, "stations": 30, "45mph": {"CSI": 0.4}, "same_as_today": {"CSI": 0.1}, "reference_CSI": 0.3,
         "gain_on_D0R": {"diff": 0.1, "low": -0.2, "high": 0.4}}
    text = "\n".join(["season so far, open stations: 200 station-days, 25 windy", "  both readings, 200 station-days",
                      ds.candidate_line("D2", m, True, True)])
    assert n.e_line(text) == {"station_days": 200, "windy": 25, "gain": 0.1, "low": -0.2, "high": 0.4, "state": "holds"}


def test_a_season_has_no_range_before_its_eighth_day():
    """The first weekly run that can leave 'open' is the one that scores 31 December, the eighth day from 24 December."""
    def rng(days):
        o = np.tile([True, False, False, False], days)
        rows = {"w": np.zeros(4 * days, int), "d": np.repeat(np.arange(days), 4), "s": np.tile(np.arange(4), days), "l": np.ones(4 * days, int), "o": o}
        return c.difference(live.load_rules(), o, np.ones(4 * days, bool), rows)
    assert rng(7)["high"] is None and rng(8)["high"] is not None


def test_verdict():
    good, zero, bad = {"low": 0.01, "high": 0.2}, {"low": 0.0, "high": 0.2}, {"low": -0.2, "high": -0.01}
    assert n.verdict("PASS", [], good)[0] == "PASS"
    assert n.verdict("PASS", [], zero)[0] == n.verdict("PASS", [], {"low": None, "high": None})[0] == "UNRESOLVED"
    assert n.verdict("PASS", [], bad)[0] == n.verdict("UNRESOLVED", [], bad)[0] == n.verdict("FAIL", ["x"], good)[0] == "FAIL"


def test_same_number_as_hrrr_never_passes():
    r = live.load_rules()
    r["independence"]["draws"] = 500
    data = live.made_up(r, np.random.default_rng(1), [0.2] * 11, [0.94] * 11, 0.77, live.PLACES)
    out = n.judge(r, data, [1.0] * 11, [str(k) for k in live.PLACES])
    assert out["against_hrrr"]["diff"] == 0 and out["verdict"] == "UNRESOLVED"
